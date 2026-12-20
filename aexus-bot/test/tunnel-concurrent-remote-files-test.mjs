// Regression test for concurrent SSH remoteFiles connections, closeRemote cleanup,
// MAX_CONNECTIONS_PER_ID idle-only eviction, checkCloudNative shared baseTarget + CLI probe coalescing,
// and scheduler transient SSH error classification.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-tunnel-concurrent-')))
const bin = path.join(temp, 'bin')
const remoteRoot = path.join(temp, 'remote')
const externalDir = path.join(temp, 'external-dir')
const stateHome = path.join(temp, 'state')
const probeLog = path.join(temp, 'claude-probes.log')

fs.mkdirSync(bin, { recursive: true })
fs.mkdirSync(remoteRoot, { recursive: true })
fs.mkdirSync(externalDir, { recursive: true })
fs.mkdirSync(stateHome, { recursive: true })

// Create 15 distinct directories for concurrency and capacity tests.
const dirs = []
for (let i = 1; i <= 15; i += 1) {
  const dir = path.join(remoteRoot, `emp-${i}`)
  fs.mkdirSync(dir, { recursive: true })
  dirs.push(dir)
}

// Deterministic local fake `ssh` executing the remote command string directly.
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/bin/sh
for arg in "$@"; do last="$arg"; done
exec sh -c "$last"
`,
  { mode: 0o755 },
)

// Deterministic fake `claude` CLI that logs every invocation for coalescing assertions.
fs.writeFileSync(
  path.join(bin, 'claude'),
  `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(probeLog)}
case "$*" in
  *--version*) sleep 0.08; echo "2.1.999 Claude Code";;
  *--help*) echo "--input-format stream-json --output-format stream-json";;
  *"auth status --json"*) echo '{"loggedIn":true}';;
  *) exit 2;;
esac
`,
  { mode: 0o755 },
)

process.env.PATH = [bin, path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter)
process.env.AEXUS_BOT_HOME = stateHome
process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules/Tunnel')

const helperSource = path.join(temp, 'helpers-entry.ts')
const helperBundle = path.join(temp, 'helpers.cjs')
fs.writeFileSync(
  helperSource,
  `export { remoteFiles, closeRemote, closeRemoteFiles, hostConnectionId, remoteFilesPoolStats } from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export { checkCloudNative, invalidateCloudNativeProbeCache } from ${JSON.stringify(path.join(root, 'src/main/cloud-native.ts'))}
export { createCloudHost, cloudHostTarget } from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { isTransientScheduledSshError } from ${JSON.stringify(path.join(root, 'src/main/scheduler/service.ts'))}
`,
)

await build({
  entryPoints: [helperSource],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: helperBundle,
  external: ['electron', 'better-sqlite3', 'node-pty'],
})

const require = createRequire(import.meta.url)
const h = require(helperBundle)

const readProbeLines = () =>
  fs.existsSync(probeLog)
    ? fs.readFileSync(probeLog, 'utf8').split('\n').filter(Boolean)
    : []

try {
  const host = h.createCloudHost({
    name: 'ConcurrentFixture',
    host: 'fixture-host',
    os: 'linux',
    defaultDirectory: remoteRoot,
  })
  const connId = h.hostConnectionId(host.id)
  const baseTarget = h.cloudHostTarget(host.id)

  // 1. 8 concurrent remoteFiles calls under the SAME id with DISTINCT target directories must all succeed with 0 evictions.
  const concurrentTargets = dirs.slice(0, 8).map((dir) => ({ ...baseTarget, directory: dir }))
  const concurrentResults = await Promise.all(
    concurrentTargets.map((target) => h.remoteFiles(connId, target, 'directory', { path: '.' })),
  )
  assert.equal(concurrentResults.length, 8)
  for (let i = 0; i < 8; i += 1) {
    assert.equal(concurrentResults[i].path, dirs[i], `target #${i + 1} must resolve its own directory`)
  }
  const statsAfter8 = h.remoteFilesPoolStats()
  assert.equal(statsAfter8.ids, 1, 'all 8 slots share outer id')
  assert.equal(statsAfter8.entries, 8, 'all 8 distinct targets remain open without evicting each other')
  assert.equal(statsAfter8.active, 0, 'all 8 calls have settled')
  console.log('PASS 1: 8 concurrent remoteFiles(sameId, distinctTargetDirs) succeeded with 0 evictions')

  // 2. closeRemote(sameId) closes ALL slots under sameId.
  h.closeRemote(connId)
  const statsAfterClose = h.remoteFilesPoolStats()
  assert.equal(statsAfterClose.ids, 0)
  assert.equal(statsAfterClose.entries, 0)
  console.log('PASS 2: closeRemote(sameId) closed all 8 slots cleanly')

  // 3. Capacity cap (MAX_CONNECTIONS_PER_ID = 12):
  //    a) Sequential 14 distinct targets evict oldest idle entries so pool stays <= 12.
  for (let i = 0; i < 14; i += 1) {
    const res = await h.remoteFiles(connId, { ...baseTarget, directory: dirs[i] }, 'directory', { path: '.' })
    assert.equal(res.path, dirs[i])
  }
  const statsSequential14 = h.remoteFilesPoolStats()
  assert.equal(statsSequential14.entries, 12, 'idle pool capped at MAX_CONNECTIONS_PER_ID = 12')

  //    b) 14 concurrent in-flight targets under sameId NEVER evict each other; once settled, idle pool trims to 12.
  h.closeRemote(connId)
  const concurrent14 = await Promise.all(
    dirs.slice(0, 14).map((dir) => h.remoteFiles(connId, { ...baseTarget, directory: dir }, 'directory', { path: '.' })),
  )
  assert.equal(concurrent14.length, 14)
  for (let i = 0; i < 14; i += 1) {
    assert.equal(concurrent14[i].path, dirs[i])
  }
  const statsAfterConcurrent14 = h.remoteFilesPoolStats()
  assert.equal(statsAfterConcurrent14.active, 0)
  assert.ok(statsAfterConcurrent14.entries <= 12, `expected <= 12 idle entries after burst, got ${statsAfterConcurrent14.entries}`)
  h.closeRemote(connId)
  console.log('PASS 3: MAX_CONNECTIONS_PER_ID = 12 evicts only idle entries and never kills in-flight calls')

  // 4. checkCloudNative shares ONE persistent baseTarget RemoteFiles connection for 6 concurrent employees
  //    inside defaultDirectory AND coalesces redundant concurrent claude CLI probes (3 probes total, not 18).
  const nativeChecks = await Promise.all(
    ['emp-1', 'emp-2', 'emp-3', 'emp-4', 'emp-5', 'emp-6'].map((rel) =>
      h.checkCloudNative(host.id, 'claude', rel),
    ),
  )
  assert.equal(nativeChecks.length, 6)
  for (let i = 0; i < 6; i += 1) {
    assert.equal(nativeChecks[i].directory, dirs[i])
    assert.equal(nativeChecks[i].authentication, 'configured')
    assert.match(nativeChecks[i].version, /2\.1\.999/)
  }
  const statsAfterNative6 = h.remoteFilesPoolStats()
  assert.equal(statsAfterNative6.entries, 1, '6 employees inside host defaultDirectory must share 1 baseTarget RemoteFiles connection')
  const probesAfter6 = readProbeLines()
  assert.equal(probesAfter6.length, 3, `expected 3 coalesced CLI probes (--version, --help, auth status), got ${probesAfter6.length}: ${JSON.stringify(probesAfter6)}`)

  // 5. External absolute directory outside defaultDirectory works without evicting baseTarget and reuses cached CLI probe.
  const extCheck = await h.checkCloudNative(host.id, 'claude', externalDir)
  assert.equal(extCheck.directory, externalDir)
  assert.equal(h.remoteFilesPoolStats().entries, 2, 'external directory opens a second slot without evicting baseTarget')
  assert.equal(readProbeLines().length, 3, 'TTL cache avoids redundant CLI probes for external directory on same host')

  // 6. Relative traversal outside defaultDirectory is still rejected.
  await assert.rejects(() => h.checkCloudNative(host.id, 'claude', '../escape'))

  // 7. Cache invalidation forces a fresh CLI probe.
  h.invalidateCloudNativeProbeCache(host.id)
  await h.checkCloudNative(host.id, 'claude', 'emp-1')
  assert.equal(readProbeLines().length, 6, 'invalidated cache re-runs the 3 CLI probes')
  console.log('PASS 4: checkCloudNative shares 1 baseTarget connection, coalesces 6x3->3 probes, supports external paths & invalidation')

  // 8. Transient SSH error classifier for scheduler retry.
  for (const msg of [
    'SSH 文件连接已关闭',
    'SSH 连接已断开',
    'SSH 连接超时，请检查主机、密钥和 known_hosts',
    'read ECONNRESET',
    'connect ETIMEDOUT 10.0.0.1:22',
    'ssh: connect to host bupt208 port 22: Connection refused',
    'Connection closed by remote host',
  ]) {
    assert.equal(h.isTransientScheduledSshError(new Error(msg)), true, `expected transient: ${msg}`)
  }
  for (const msg of [
    'Employee is busy',
    'Employee engine changed; update this schedule before running it',
    'Unknown employee',
  ]) {
    assert.equal(h.isTransientScheduledSshError(new Error(msg)), false, `expected non-transient: ${msg}`)
  }
  console.log('PASS 5: scheduler transient SSH error classifier verified')
} finally {
  h.closeRemoteFiles()
  fs.rmSync(temp, { recursive: true, force: true })
}
