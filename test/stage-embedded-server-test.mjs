import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APPROVED_SERVER_OUTPUTS, SERVER_REQUIRED_RESOURCES } from '../scripts/package-server.mjs'
import { stageEmbeddedServer } from '../scripts/stage-embedded-server.mjs'

const nodeBin = process.argv[2] ?? process.execPath
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-server-'))
const targetDir = path.join(temp, 'embedded server')
try {
  await assert.rejects(stageEmbeddedServer({ targetDir: process.cwd(), skipBuild: true }), /non-staging/)
  await stageEmbeddedServer({ targetDir, skipBuild: true, nodeBin })
  for (const file of [...SERVER_REQUIRED_RESOURCES, ...APPROVED_SERVER_OUTPUTS]) {
    assert.ok(fs.existsSync(path.join(targetDir, file)), file)
  }
  assert.equal(fs.existsSync(path.join(targetDir, 'node_modules/typescript')), false)
  // License resources contain pre-existing source archives. Staging must not produce a server archive.
  assert.ok(!fs.readdirSync(targetDir).some(name => name.endsWith('.tar.gz')))
  const base = fs.realpathSync(targetDir) + path.sep
  const entries = fs.readdirSync(targetDir, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name)
    assert.doesNotMatch(entry.name, /^(?:\.env|\.git$|\.aexus-bot$|__pycache__$|workspaces$|test-results$)/)
    if (entry.isSymbolicLink()) assert.ok(fs.realpathSync(file).startsWith(base), file)
    if (process.platform === 'darwin' && entry.isFile()) {
      assert.doesNotMatch(entry.name, /\.(exe|dll|so|pdb)$/i)
      if (entry.name.endsWith('.node') || entry.name === 'spawn-helper') {
        execFileSync('lipo', [file, '-verify_arch', process.arch === 'x64' ? 'x86_64' : process.arch])
      }
    }
  }
  if (process.platform !== 'win32') {
    fs.accessSync(path.join(targetDir, 'bin/agents'), fs.constants.X_OK)
    execFileSync(nodeBin, ['-e', `
      const pty = require('node-pty').spawn('/bin/echo', ['staged-pty'], { cwd: process.cwd() })
      let output = ''
      pty.onData(data => output += data)
      pty.onExit(({exitCode}) => {
        if (exitCode !== 0 || !output.includes('staged-pty')) throw Error('PTY failed')
      })
    `], { cwd: targetDir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 10000 })
  }
  console.log('PASS portable server, production dependencies, host binaries, symlinks and PTY')
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'embedded-server-test.mjs'), targetDir, nodeBin],
    { stdio: 'inherit', timeout: 90000 })
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
