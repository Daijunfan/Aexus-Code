// Seat 10 Round 2 regression suite: Cross-Cloud Hosts, Tunnel Client, Remote Workspaces & Transfers
// Covers R2-CLD-03 (windowsTerminal SSH flags/quoting, cloudHostFingerprints malformed lines/IPv6/ssh -G -F /dev/null,
// uploads.ts SHA-256 & saveDownload O_NOFOLLOW/symlink guard, transfers.ts Windows backslash normalization,
// employee-workspace-removal homedir() ancestor guard, tunnelConfig expandHomePath), R2-SEC-08 (cloud-hosts secret-box & SSH file checks),
// R2-CLN-08 (tunnel-files.ts split & domains/cloud-hosts.ts channel storage check), and R2-PRF-01 (0 readStore() callers).
// Runs in isolated temp AEXUS_BOT_HOME & fake HOME (zero live SSH hosts, zero model calls, zero UI windows).

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const rawTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-10-r2-'))
const temp = fs.realpathSync(rawTemp)

// Deliberately place AEXUS_BOT_HOME and workspacesRoot OUTSIDE homeParent/alice
// so Test 4 verifies homedir() ancestor protection independently of APP_HOME & workspacesRoot!
const bin = path.join(temp, 'bin')
const stateHome = path.join(temp, 'isolated-state')
const workspacesRoot = path.join(temp, 'isolated-workspaces')
const homeParent = path.join(temp, 'users-container')
const fakeUserHome = path.join(homeParent, 'alice')
const remoteRoot = path.join(temp, 'remote-root')
const fakeNodeModules = path.join(temp, 'fake-node-modules')
const sshLogFile = path.join(temp, 'ssh-invocations.jsonl')
const ptyLogFile = path.join(temp, 'pty-invocations.jsonl')

for (const dir of [
  bin,
  stateHome,
  workspacesRoot,
  fakeUserHome,
  remoteRoot,
  path.join(fakeNodeModules, 'node-pty'),
]) {
  fs.mkdirSync(dir, { recursive: true })
}

// Deterministic mock `node-pty` package so `windowsTerminal()` can be tested end-to-end on any OS
fs.writeFileSync(
  path.join(fakeNodeModules, 'node-pty', 'package.json'),
  JSON.stringify({ name: 'node-pty', version: '1.0.0', main: 'index.js' }),
)
fs.writeFileSync(
  path.join(fakeNodeModules, 'node-pty', 'index.js'),
  `const fs = require('node:fs');
exports.spawn = function spawn(command, args, options) {
  fs.appendFileSync(${JSON.stringify(ptyLogFile)}, JSON.stringify({ command, args, cwd: options.cwd, cols: options.cols, rows: options.rows, env: { TERM: options.env.TERM, SSH_ASKPASS: options.env.SSH_ASKPASS, SSH_ASKPASS_REQUIRE: options.env.SSH_ASKPASS_REQUIRE, DISPLAY: options.env.DISPLAY } }) + '\\n');
  let onDataCb = () => {};
  let onExitCb = () => {};
  setImmediate(() => {
    onDataCb('MOCK_CONPTY_READY\\r\\n');
  });
  return {
    pid: 42424,
    onData(cb) { onDataCb = cb; },
    onExit(cb) { onExitCb = cb; },
    write(data) { onDataCb('ECHO:' + data); },
    resize() {},
    kill() { setImmediate(() => onExitCb({ exitCode: 0 })); },
  };
};
`,
)

// Deterministic mock `ssh` & `ssh-keyscan`
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/usr/bin/env python3
import json, sys
argv = sys.argv[1:]
with open(${JSON.stringify(sshLogFile)}, 'a', encoding='utf-8') as log:
    log.write(json.dumps({'tool': 'ssh', 'argv': argv}) + '\\n')
if '-G' in argv:
    host_arg = argv[-1]
    addr = host_arg.split('@')[-1]
    print('hostname ' + addr)
    port = '22'
    if '-p' in argv:
        idx = argv.index('-p')
        if idx + 1 < len(argv):
            port = argv[idx + 1]
    print('port ' + port)
    sys.exit(0)
sys.exit(0)
`,
  { mode: 0o755 },
)

fs.writeFileSync(
  path.join(bin, 'ssh-keyscan'),
  `#!/usr/bin/env python3
import json, sys
argv = sys.argv[1:]
with open(${JSON.stringify(sshLogFile)}, 'a', encoding='utf-8') as log:
    log.write(json.dumps({'tool': 'ssh-keyscan', 'argv': argv}) + '\\n')
addr = argv[-1]
# Emit blank lines, comments, 1-token & 2-token malformed warning lines, 3-token non-base64 error line, then valid key
print('')
print('# comment banner from ssh-keyscan')
print('malformed_single_token')
print('Warning: two_tokens_only')
print(f'{addr} ssh-rsa not-valid-base64!!!')
print(f'{addr} ssh-ed25519 Zml4dHVyZS1pcHY2LWtleQ==')
`,
  { mode: 0o755 },
)

process.env.PATH = [bin, path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(
  path.delimiter,
)
process.env.NODE_PATH = fakeNodeModules
process.env.HOME = fakeUserHome
process.env.USERPROFILE = fakeUserHome
process.env.AEXUS_BOT_HOME = stateHome
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesRoot
process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules/Tunnel')

const Module = createRequire(import.meta.url)('node:module')
Module._initPaths()

fs.writeFileSync(path.join(stateHome, 'control.token'), 'seat-10-r2-test-token\n', { mode: 0o600 })

// Wait briefly if Seat 03 is concurrently writing `openNoFollowWrite` into `src/main/fs/path-guard.ts`
const pathGuardPath = path.join(root, 'src/main/fs/path-guard.ts')
for (let attempt = 0; attempt < 15; attempt++) {
  const src = fs.readFileSync(pathGuardPath, 'utf8')
  if (src.includes('export function openNoFollowWrite')) break
  if (attempt === 14) {
    throw new Error('Upstream Seat 03 export `openNoFollowWrite` in src/main/fs/path-guard.ts has not landed yet')
  }
  await new Promise((r) => setTimeout(r, 20_000))
}

const entryFile = path.join(temp, 'seat-10-r2-entry.ts')
const bundleFile = path.join(temp, 'seat-10-r2-bundle.cjs')
fs.writeFileSync(
  entryFile,
  `export * as tunnel from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export * as tunnelFiles from ${JSON.stringify(path.join(root, 'src/main/tunnel-files.ts'))}
export {
  buildWindowsSshInvocation,
  windowsTerminal,
} from ${JSON.stringify(path.join(root, 'src/main/terminal-windows.ts'))}
export {
  createCloudHost,
  removeCloudHost,
  cloudHostCredentials,
  cloudHostPassword,
  cloudHostFingerprints,
  expandHomePath,
  parseSshKeyscanOutput,
  unbracketSshAddress,
} from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { cloudHostsDomain } from ${JSON.stringify(path.join(root, 'src/main/domains/cloud-hosts.ts'))}
export {
  beginUpload,
  uploadChunk,
  commitUpload,
  abortUpload,
  saveDownload,
  closeUploads,
} from ${JSON.stringify(path.join(root, 'src/main/uploads.ts'))}
export {
  startTransfer,
  getTransfer,
  closeTransfers,
  normalizeTransferRelativePath,
} from ${JSON.stringify(path.join(root, 'src/main/transfers.ts'))}
export { removeEmployeeWorkspace } from ${JSON.stringify(path.join(root, 'src/main/employee-workspace-removal.ts'))}
export { updateStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export { withCaller, operatorContext } from ${JSON.stringify(path.join(root, 'src/main/request-context.ts'))}
export { closeChannelStore } from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}
`,
)

await build({
  entryPoints: [entryFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundleFile,
  external: ['electron', 'better-sqlite3', 'node-pty'],
})

const require = createRequire(import.meta.url)
const m = require(bundleFile)

const asOperator = (fn) => m.withCaller({ ...m.operatorContext(), clientId: 'seat-10-r2-test' }, fn)

const readJsonl = (filePath) =>
  fs.existsSync(filePath)
    ? fs
        .readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

try {
  // -------------------------------------------------------------------------
  // Test 1: R2-CLD-03 windowsTerminal SSH hardening flags & spaced known_hosts quoting
  // -------------------------------------------------------------------------
  const spacedDir = path.join(temp, 'My User', '.aexus-bot')
  fs.mkdirSync(spacedDir, { recursive: true })
  const spacedKnownHosts = path.join(spacedDir, 'known_hosts')
  const spacedIdentity = path.join(spacedDir, 'id_ed25519')
  fs.writeFileSync(spacedKnownHosts, 'fixture ssh-ed25519 Zml4dHVyZQ==\n', { mode: 0o600 })
  fs.writeFileSync(spacedIdentity, 'PRIVATE-KEY\n', { mode: 0o600 })

  const winSpec = m.buildWindowsSshInvocation(
    {
      host: 'dev@win-cloud.example.com',
      os: 'windows',
      port: 2222,
      directory: 'D:\\Workspaces\\Agent One',
      knownHosts: spacedKnownHosts,
      identityFile: spacedIdentity,
    },
    { TERM: 'xterm-256color' },
    'win32',
  )

  const hasOpt = (argv, optVal) =>
    argv.some((tok, idx) => tok === '-o' && argv[idx + 1] === optVal)

  assert.equal(hasOpt(winSpec.args, 'BatchMode=yes'), true, 'must include -o BatchMode=yes when no askpass')
  assert.equal(hasOpt(winSpec.args, 'StrictHostKeyChecking=yes'), true)
  assert.equal(hasOpt(winSpec.args, 'NumberOfPasswordPrompts=1'), true, 'must include -o NumberOfPasswordPrompts=1')
  assert.equal(hasOpt(winSpec.args, 'IdentitiesOnly=yes'), true, 'must include -o IdentitiesOnly=yes')
  assert.equal(hasOpt(winSpec.args, 'ServerAliveInterval=15'), true)
  assert.equal(hasOpt(winSpec.args, 'ServerAliveCountMax=2'), true, 'must include -o ServerAliveCountMax=2')
  assert.equal(
    hasOpt(winSpec.args, `UserKnownHostsFile="${spacedKnownHosts}"`),
    true,
    'UserKnownHostsFile must wrap path with spaces in inner double quotes',
  )
  const dashFIdx = winSpec.args.indexOf('-F')
  assert.ok(dashFIdx >= 0 && winSpec.args[dashFIdx + 1] === 'NUL', 'win32 host without sshConfig must pass -F NUL')
  assert.equal(winSpec.args.at(-3), '--')
  assert.equal(winSpec.args.at(-2), 'dev@win-cloud.example.com')
  assert.match(winSpec.args.at(-1), /powershell\.exe .* -EncodedCommand /)

  // Also test POSIX remote target through real windowsTerminal() broker + fake node-pty
  const broker = m.windowsTerminal(
    temp,
    {
      host: 'ubuntu@posix-box.example.com',
      os: 'linux',
      directory: '/srv/work/proj',
      knownHosts: spacedKnownHosts,
    },
    120,
    30,
  )
  await new Promise((r) => setTimeout(r, 30))
  broker.kill()
  await new Promise((r) => setTimeout(r, 30))
  const ptyCalls = readJsonl(ptyLogFile)
  assert.equal(ptyCalls.length, 1)
  assert.equal(hasOpt(ptyCalls[0].args, 'BatchMode=yes'), true)
  assert.equal(hasOpt(ptyCalls[0].args, 'NumberOfPasswordPrompts=1'), true)
  assert.equal(hasOpt(ptyCalls[0].args, 'IdentitiesOnly=yes'), true)
  assert.equal(hasOpt(ptyCalls[0].args, 'ServerAliveCountMax=2'), true)
  assert.equal(hasOpt(ptyCalls[0].args, `UserKnownHostsFile="${spacedKnownHosts}"`), true)
  assert.match(ptyCalls[0].args.at(-1), /cd -- '\/srv\/work\/proj'/)
  console.log('PASS [Test 1]: windowsTerminal SSH hardening flags & quoted UserKnownHostsFile verified')

  // -------------------------------------------------------------------------
  // Test 2: R2-CLD-03 cloudHostFingerprints malformed lines, bracketed IPv6, -F /dev/null & R2-SEC-08 file checks
  // -------------------------------------------------------------------------
  const ipv6Host = m.createCloudHost({
    name: 'IPv6LoopbackHost',
    host: 'djf@[::1]',
    os: 'linux',
    port: 2200,
    defaultDirectory: remoteRoot,
  })
  const fps = await m.cloudHostFingerprints(ipv6Host.id)
  assert.equal(fps.length, 1, 'malformed/comment/warning ssh-keyscan lines must be skipped without TypeError')
  assert.equal(fps[0].algorithm, 'ssh-ed25519')
  assert.match(fps[0].fingerprint, /^SHA256:/)

  const sshLogs = readJsonl(sshLogFile)
  const sshGCall = sshLogs.find((entry) => entry.tool === 'ssh' && entry.argv.includes('-G'))
  assert.ok(sshGCall, 'expected ssh -G call')
  const fFlagIdx = sshGCall.argv.indexOf('-F')
  assert.ok(
    fFlagIdx >= 0 && (sshGCall.argv[fFlagIdx + 1] === '/dev/null' || sshGCall.argv[fFlagIdx + 1] === 'NUL'),
    'ssh -G without sshConfig must pass -F /dev/null (or NUL) to avoid executing ~/.ssh/config Match exec',
  )
  const keyscanCall = sshLogs.find((entry) => entry.tool === 'ssh-keyscan')
  assert.ok(keyscanCall, 'expected ssh-keyscan call')
  assert.equal(keyscanCall.argv.at(-2), '--')
  assert.equal(keyscanCall.argv.at(-1), '::1', 'bracketed IPv6 [::1] must be unbracketed to ::1 for ssh-keyscan')
  m.removeCloudHost(ipv6Host.id)

  // R2-SEC-08: cloudHostCredentials rejects symlink & oversized (> 2 MiB) SSH files
  const secretTarget = path.join(temp, 'outside-secret.txt')
  fs.writeFileSync(secretTarget, 'TOP-SECRET-TOKEN', { mode: 0o600 })
  const symlinkKey = path.join(temp, 'symlink-id_rsa')
  fs.symlinkSync(secretTarget, symlinkKey)

  const symHost = m.createCloudHost({
    name: 'SymlinkKeyHost',
    host: 'djf@example.com',
    os: 'linux',
    defaultDirectory: remoteRoot,
    identityFile: symlinkKey,
    password: 'vault-roundtrip-password',
  })
  assert.equal(m.cloudHostPassword(symHost.id), 'vault-roundtrip-password')
  assert.throws(
    () => m.cloudHostCredentials(symHost.id, true),
    /普通文件|软链接/,
    'cloudHostCredentials must reject symlinked identityFile',
  )
  const hugeKey = path.join(temp, 'huge-id_rsa')
  fs.writeFileSync(hugeKey, Buffer.alloc(2 * 1024 * 1024 + 64, 0x41), { mode: 0o600 })
  const hugeHost = m.createCloudHost({
    name: 'HugeKeyHost',
    host: 'djf@example.com',
    os: 'linux',
    defaultDirectory: remoteRoot,
    identityFile: hugeKey,
  })
  assert.throws(
    () => m.cloudHostCredentials(hugeHost.id, true),
    /2 MiB/,
    'cloudHostCredentials must reject SSH files larger than 2 MiB',
  )
  m.removeCloudHost(symHost.id)
  m.removeCloudHost(hugeHost.id)
  console.log('PASS [Test 2]: cloudHostFingerprints malformed-line resilience, IPv6 unbracketing, -F /dev/null & SSH file checks verified')

  // -------------------------------------------------------------------------
  // Test 3: R2-CLD-03 uploads.ts SHA-256 verification, saveDownload symlink rejection & transfers.ts Windows `\`
  // -------------------------------------------------------------------------
  const uploadDir = path.join(temp, 'uploads-target')
  fs.mkdirSync(uploadDir, { recursive: true })
  const payloadA = Buffer.from('Hello Seat 10 Chunk 1 -- ')
  const payloadB = Buffer.from('Hello Seat 10 Chunk 2 !!')
  const fullPayload = Buffer.concat([payloadA, payloadB])
  const shaA = crypto.createHash('sha256').update(payloadA).digest('hex')
  const shaB = crypto.createHash('sha256').update(payloadB).digest('hex')
  const shaFull = crypto.createHash('sha256').update(fullPayload).digest('hex')
  const wrongSha = '0'.repeat(64)

  // 3a. Valid chunkSha256 + expectedSha256 succeeds and returns sha256
  await asOperator(async () => {
    const up = await m.beginUpload(
      { local: true, path: '.' },
      { root: uploadDir, path: '.' },
      'verified.bin',
      fullPayload.length,
    )
    await m.uploadChunk(up.id, 0, payloadA.toString('base64'), shaA)
    await m.uploadChunk(up.id, payloadA.length, payloadB.toString('base64'), shaB)
    const committed = await m.commitUpload(up.id, shaFull)
    assert.equal(committed.state, 'completed')
    assert.equal(committed.sha256, shaFull)
    assert.equal(fs.readFileSync(path.join(uploadDir, 'verified.bin')).equals(fullPayload), true)
  })

  // 3b. Mismatching chunkSha256 aborts upload and cleans stage directory
  await asOperator(async () => {
    const up = await m.beginUpload(
      { local: true, path: '.' },
      { root: uploadDir, path: '.' },
      'bad-chunk.bin',
      payloadA.length,
    )
    await assert.rejects(
      () => m.uploadChunk(up.id, 0, payloadA.toString('base64'), wrongSha),
      /SHA-256 mismatch/i,
    )
    await assert.rejects(() => m.commitUpload(up.id), /Unknown upload/)
    assert.equal(fs.existsSync(path.join(uploadDir, 'bad-chunk.bin')), false)
    assert.equal(
      fs.readdirSync(uploadDir).filter((n) => n.startsWith('.agents-transfer-')).length,
      0,
      'aborted chunk mismatch must remove staging directory',
    )
  })

  // 3c. Mismatching expectedSha256 on commitUpload aborts and never commits target file
  await asOperator(async () => {
    const up = await m.beginUpload(
      { local: true, path: '.' },
      { root: uploadDir, path: '.' },
      'bad-total.bin',
      payloadA.length,
    )
    await m.uploadChunk(up.id, 0, payloadA.toString('base64'), shaA)
    await assert.rejects(() => m.commitUpload(up.id, wrongSha), /SHA-256 checksum mismatch/i)
    assert.equal(fs.existsSync(path.join(uploadDir, 'bad-total.bin')), false)
  })

  // 3d. saveDownload refuses overwriting existing symlink and dangling symlink (even with overwrite = true)
  const downloadSourceDir = path.join(temp, 'download-source')
  const downloadDestDir = path.join(temp, 'download-dest')
  fs.mkdirSync(downloadSourceDir, { recursive: true })
  fs.mkdirSync(downloadDestDir, { recursive: true })
  fs.writeFileSync(path.join(downloadSourceDir, 'report.txt'), 'SAFE-DOWNLOAD-CONTENT')

  const victimFile = path.join(temp, 'victim-protected.txt')
  fs.writeFileSync(victimFile, 'ORIGINAL-VICTIM-DATA')
  const symlinkDest = path.join(downloadDestDir, 'evil-link.txt')
  fs.symlinkSync(victimFile, symlinkDest)
  const danglingDest = path.join(downloadDestDir, 'dangling-link.txt')
  fs.symlinkSync(path.join(temp, 'does-not-exist-target.txt'), danglingDest)

  await asOperator(async () => {
    await assert.rejects(
      () => m.saveDownload({ root: downloadSourceDir, path: 'report.txt' }, symlinkDest, true),
      /symbolic link/i,
      'saveDownload(..., overwrite=true) must refuse overwriting a symbolic link',
    )
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'ORIGINAL-VICTIM-DATA', 'symlink target must remain untouched')

    await assert.rejects(
      () => m.saveDownload({ root: downloadSourceDir, path: 'report.txt' }, danglingDest, false),
      /symbolic link/i,
      'saveDownload must refuse writing through a dangling symbolic link',
    )

    const cleanDest = path.join(downloadDestDir, 'clean.txt')
    const saved = await m.saveDownload({ root: downloadSourceDir, path: 'report.txt' }, cleanDest, false)
    assert.equal(saved.saved, true)
    assert.equal(fs.readFileSync(cleanDest, 'utf8'), 'SAFE-DOWNLOAD-CONTENT')
  })

  // 3e. transfers.ts normalizes Windows `\` relative paths when copying to a POSIX destination
  const posixTransferTarget = path.join(temp, 'posix-transfer-target')
  fs.mkdirSync(posixTransferTarget, { recursive: true })
  const winFileBytes = Buffer.from('WINDOWS-BACKSLASH-SOURCE-CONTENT')
  const winVirtualSource = {
    root: 'C:\\Users\\dev\\ws',
    path: 'winpkg',
    read: async (op, args) => {
      if (op === 'copy-info') {
        if (args.path === 'winpkg') {
          return { exists: true, directory: true, regular: false, symlink: false, bytes: 0, modifiedAt: 1000, mode: 0o755 }
        }
        if (args.path === 'winpkg/sub/readme.md') {
          return {
            exists: true,
            directory: false,
            regular: true,
            symlink: false,
            bytes: winFileBytes.length,
            modifiedAt: 2000,
            mode: 0o644,
          }
        }
        return { exists: false }
      }
      if (op === 'list') {
        if (args.path === 'winpkg') {
          return {
            root: 'C:\\Users\\dev\\ws',
            path: 'winpkg',
            entries: [
              // Simulate Windows files.ts returning backslash paths + case-variant .AEXUS-BOT
              { name: '.AEXUS-BOT', path: 'winpkg\\.AEXUS-BOT', directory: true, symlink: false, bytes: 0, modifiedAt: 1000, mode: 0o755 },
              { name: 'sub', path: 'winpkg\\sub', directory: true, symlink: false, bytes: 0, modifiedAt: 1000, mode: 0o755 },
            ],
          }
        }
        if (args.path === 'winpkg/sub') {
          return {
            root: 'C:\\Users\\dev\\ws',
            path: 'winpkg\\sub',
            entries: [
              {
                name: 'readme.md',
                path: 'winpkg\\sub\\readme.md',
                directory: false,
                symlink: false,
                bytes: winFileBytes.length,
                modifiedAt: 2000,
                mode: 0o644,
              },
            ],
          }
        }
      }
      if (op === 'copy-read' && args.path === 'winpkg/sub/readme.md') {
        return {
          data: winFileBytes.toString('base64'),
          bytes: winFileBytes.length,
          modifiedAt: 2000,
        }
      }
      throw new Error(`Unexpected virtual win source op=${op} path=${args.path}`)
    },
  }
  const winTransferJob = m.startTransfer(
    { local: true, path: 'winpkg' },
    { local: true, path: '.' },
    winVirtualSource,
    { root: posixTransferTarget, path: '.' },
  )
  for (let i = 0; i < 100; i++) {
    const st = m.getTransfer(winTransferJob.id)
    if (['completed', 'failed', 'cancelled'].includes(st.state)) break
    await new Promise((r) => setTimeout(r, 20))
  }
  const finalTransfer = m.getTransfer(winTransferJob.id)
  assert.equal(finalTransfer.state, 'completed', finalTransfer.error)
  assert.equal(
    fs.readFileSync(path.join(posixTransferTarget, 'winpkg', 'sub', 'readme.md'), 'utf8'),
    'WINDOWS-BACKSLASH-SOURCE-CONTENT',
  )
  assert.equal(fs.existsSync(path.join(posixTransferTarget, 'winpkg', '.AEXUS-BOT')), false)
  console.log('PASS [Test 3]: uploads.ts SHA-256 integrity, saveDownload symlink refusal & transfers.ts Windows backslash normalization verified')

  // -------------------------------------------------------------------------
  // Test 4: R2-CLD-03 employee-workspace-removal homedir() ancestor guard & tunnelConfig `~\` expansion
  // -------------------------------------------------------------------------
  assert.notEqual(
    path.dirname(stateHome),
    homeParent,
    'sanity: APP_HOME must live outside homeParent so test isolates homedir() ancestor check',
  )
  assert.equal(os.homedir(), fakeUserHome)
  fs.writeFileSync(path.join(fakeUserHome, 'precious-user-file.txt'), 'DO-NOT-DELETE')

  const dangerousHomeAncestorEmp = {
    id: 'emp_home_ancestor_10',
    title: 'Home Ancestor Danger',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    cwd: homeParent, // parent of os.homedir() (/Users equivalent)
    createdAt: Date.now(),
  }
  m.updateStore((s) => {
    s.sessions.push(dangerousHomeAncestorEmp)
  })
  await assert.rejects(
    () => m.removeEmployeeWorkspace(dangerousHomeAncestorEmp.id, false),
    /系统目录|其他员工/,
    'removeEmployeeWorkspace must block deleting an ancestor of os.homedir() even when APP_HOME is elsewhere',
  )
  assert.equal(fs.existsSync(path.join(fakeUserHome, 'precious-user-file.txt')), true)
  m.updateStore((s) => {
    s.sessions = s.sessions.filter((c) => c.id !== dangerousHomeAncestorEmp.id)
  })

  // tunnelConfig Windows `~\` and POSIX `~/` expansion via expandHomePath
  const homeSshDir = path.join(fakeUserHome, '.ssh')
  fs.mkdirSync(homeSshDir, { recursive: true })
  const winTildeKey = path.join(homeSshDir, 'win_tilde_key')
  fs.writeFileSync(winTildeKey, 'WIN-TILDE-KEY\n', { mode: 0o600 })
  const cfgWinTilde = m.tunnel.tunnelConfig({
    host: 'dev@box',
    os: 'windows',
    directory: 'C:\\work',
    identityFile: '~\\.ssh\\win_tilde_key',
  })
  assert.equal(cfgWinTilde.identity_file, winTildeKey, 'tunnelConfig must expand ~\\ paths via expandHomePath')
  console.log('PASS [Test 4]: employee-workspace-removal homedir() ancestor protection & tunnelConfig ~\\ expansion verified')

  // -------------------------------------------------------------------------
  // Test 5: R2-PRF-01 (0 readStore() callers in Seat 10 files) & tunnel-files.ts split bounds
  // -------------------------------------------------------------------------
  const seat10OwnedFiles = [
    'src/main/cloud-hosts.ts',
    'src/main/cloud-native.ts',
    'src/main/domains/cloud-hosts.ts',
    'src/main/employee-workspace-removal.ts',
    'src/main/host-connections.ts',
    'src/main/terminal-output.ts',
    'src/main/terminal-windows.ts',
    'src/main/terminals.ts',
    'src/main/transfers.ts',
    'src/main/tunnel.ts',
    'src/main/tunnel-files.ts',
    'src/main/uploads.ts',
    'src/main/windows-askpass.ts',
    'src/main/workspaces.ts',
    'src/shared/employee-host.ts',
    'src/shared/remote.ts',
    'src/shared/transfers.ts',
  ]
  for (const rel of seat10OwnedFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.equal(
      /\breadStore\s*\(/.test(content),
      false,
      `Seat 10 file ${rel} must not contain mutable readStore() calls (use readStoreReadOnly())`,
    )
  }
  const tunnelLoc = fs.readFileSync(path.join(root, 'src/main/tunnel.ts'), 'utf8').split('\n').length
  const tunnelFilesLoc = fs.readFileSync(path.join(root, 'src/main/tunnel-files.ts'), 'utf8').split('\n').length
  assert.ok(tunnelLoc < 650, `Expected tunnel.ts < 650 LOC after extraction, got ${tunnelLoc}`)
  assert.ok(tunnelFilesLoc < 650, `Expected tunnel-files.ts < 650 LOC, got ${tunnelFilesLoc}`)
  for (const exportedName of [
    'tunnelDirectory',
    'python',
    'tunnelConfig',
    'checkRemote',
    'pingRemote',
    'prepareRemote',
    'isFatalTunnelError',
    'RemoteFiles',
    'remoteFilesPoolStats',
    'remoteFiles',
    'closeRemote',
    'closeRemoteTarget',
    'closeRemoteForHost',
    'closeRemoteFiles',
    'stopTunnel',
    'hostConnectionId',
    'resolveEmployeeWorkspace',
    'closeRemoteExecPoolForHost',
    'closeRemoteExecPool',
    'remoteExecPoolStats',
    'executeRemote',
    'openTunnelTools',
  ]) {
    assert.ok(
      exportedName in m.tunnel,
      `tunnel.ts must preserve frozen export: ${exportedName}`,
    )
  }
  console.log(`PASS [Test 5]: 0 readStore() calls across all 17 Seat 10 files; tunnel.ts=${tunnelLoc} LOC, tunnel-files.ts=${tunnelFilesLoc} LOC`)
  console.log('ALL SEAT-10 ROUND 2 REGRESSION TESTS PASSED')
} finally {
  await m.closeUploads()
  await m.closeTransfers()
  m.tunnel.closeRemoteFiles()
  m.closeChannelStore()
  fs.rmSync(temp, { recursive: true, force: true })
}
