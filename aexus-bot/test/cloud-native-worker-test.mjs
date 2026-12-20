import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-native-core-')))
const remote = path.join(temp, 'remote')
const bin = path.join(temp, 'bin')
const home = path.join(temp, 'user')
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

for (const dir of [remote, bin, home]) fs.mkdirSync(dir)
const cwd = path.join(remote, 'claude')
const project = path.join(home, '.claude/projects/fixture')
fs.mkdirSync(cwd)
fs.mkdirSync(project, { recursive: true })

const transcript = path.join(project, id + '.jsonl')
fs.writeFileSync(
  transcript,
  JSON.stringify({ type: 'user', cwd, message: { content: '帮我查看工作目录' } }) +
    '\n' +
    JSON.stringify({ type: 'assistant', cwd, message: { content: [{ type: 'text', text: '目录已确认' }] } }) +
    '\n',
)

fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/bin/sh
for arg in "$@"; do last="$arg"; done
exec sh -c "$last"
`,
  { mode: 0o755 },
)

fs.writeFileSync(
  path.join(bin, 'claude'),
  `#!/bin/sh
case "$*" in
  *--version*) echo "2.1.233 Claude Code";;
  *--help*) echo "--input-format stream-json --output-format stream-json";;
  *"auth status --json"*) echo "{\\"loggedIn\\":true}";;
  *) exit 2;;
esac
`,
  { mode: 0o755 },
)

const env = {
  ...process.env,
  HOME: home,
  PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  AEXUS_BOT_HOME: path.join(temp, 'state'),
  AEXUS_BOT_TUNNEL_DIR: path.join(root, 'Modules/Tunnel'),
}
for (const key of Object.keys(env)) {
  if (key.startsWith('AEXUS_BOT_TOKEN') || ['AEXUS_BOT_EMPLOYEE', 'AEXUS_BOT_SOCKET', 'AEXUS_BOT_PORT'].includes(key)) {
    delete env[key]
  }
}

const daemon = spawn(process.execPath, [root + '/bin/agents', 'serve'], { env, stdio: 'ignore' })
const done = new Promise((resolve) => daemon.once('exit', resolve))

const cli = async (...args) => {
  try {
    const r = JSON.parse(
      (await promisify(execFile)(process.execPath, [root + '/bin/agents', ...args, '--json'], { env, timeout: 30000 }))
        .stdout,
    )
    if (!r.ok) throw Error(r.error)
    return r.data
  } catch (error) {
    if (error.stdout) throw Error(JSON.parse(error.stdout).error)
    throw error
  }
}

try {
  for (let n = 0; n < 80; n++) {
    try {
      await cli('status')
      break
    } catch {
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  const host = await cli(
    'host',
    'create',
    '--data',
    JSON.stringify({ name: 'Fixture', host: 'fixture', os: 'linux', defaultDirectory: remote }),
  )

  const card = await cli(
    'card',
    'create',
    '--title',
    'Claude native',
    '--host-id',
    host.id,
    '--remote-dir',
    remote,
    '--kind',
    'cloud-native-worker',
    '--engine',
    'claude',
    '--model',
    'claude-fixture',
    '--directory-mode',
    'bind',
    '--cwd',
    'claude',
  )

  const sessions = await cli('engine', 'remote-sessions', '--host-id', host.id, '--engine', 'claude')
  assert.ok(sessions.sessions.some((value) => value.id === id && value.cwd === cwd))

  const bound = await cli('card', 'native-bind', card.id, id)
  assert.equal(bound.imported, 2)
  assert.equal(bound.card.nativeOwnership, 'external')
  assert.match((await cli('session', 'transcript', card.id)).text, /目录已确认/)

  // Explicit native fork on remote cloud-native Claude still rejects cleanly without creating a directory.
  await assert.rejects(() =>
    cli('card', 'clone', card.id, '--title', 'Impossible Native Claude clone', '--context-mode', 'native'),
  )
  assert.ok(!fs.existsSync(path.join(remote, 'Impossible Native Claude clone')))

  // Default (auto) clone of remote cloud-native Claude succeeds via portable context while keeping the external session untouched.
  const cloned = await cli('card', 'clone', card.id, '--title', 'Portable Claude clone', '--model', 'claude-fixture')
  assert.equal(cloned.clonedFrom, card.id)
  assert.equal(cloned.kind, 'cloud-native-worker')
  assert.equal(cloned.engine, 'claude')
  assert.equal(cloned.hostId, host.id)
  assert.equal(cloned.claudeSessionId, undefined)
  assert.equal(cloned.nativeOwnership, undefined)
  assert.equal(cloned.nativeOrigin?.hostId, host.id)
  assert.equal(cloned.nativeOrigin?.directory, cloned.cwd)
  assert.equal(cloned.clonedContext?.mode, 'portable')
  assert.equal(cloned.clonedContext?.pendingInjection, true)
  assert.equal(cloned.clonedContext?.sourceEmployeeId, card.id)
  assert.match((await cli('session', 'transcript', cloned.id)).text, /目录已确认/)
  const archiveDir = cloned.clonedContext?.archiveDir || '.aexus-cloned-context'
  const contextFile = path.join(cloned.cwd, archiveDir, 'context.md')
  assert.ok(fs.existsSync(contextFile), 'portable context.md must be provisioned on remote host')
  assert.match(fs.readFileSync(contextFile, 'utf8'), /目录已确认/)

  await cli('card', 'remove', cloned.id)
  assert.ok(fs.existsSync(transcript), 'removing cloned employee retains the original remote Claude session')
  await cli('card', 'remove', card.id)
  assert.ok(fs.existsSync(transcript), 'removing an imported employee retains the original remote Claude session')
  console.log(
    'PASS remote Claude history listing/binding, imported transcript, explicit native-clone rejection, portable cloud-native Claude cloning and external-session ownership',
  )
} finally {
  daemon.kill('SIGTERM')
  await done
  fs.rmSync(temp, { recursive: true, force: true })
}
