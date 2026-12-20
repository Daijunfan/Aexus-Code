import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  const required = [
    ...SERVER_REQUIRED_RESOURCES.filter(file => !file.endsWith('.md')), ...APPROVED_SERVER_OUTPUTS,
    'API.md', 'PERMISSIONS.md', 'ARCHITECTURE.md', 'THIRD_PARTY_NOTICES.md', 'LICENSING.md',
    'licenses/simple-icons-CC0-1.0.txt', 'docs/managers/commands.json', 'docs/AGENT_CONTEXT.md',
    'node_modules/fflate/package.json', 'node_modules/remark-gfm/package.json',
    ...['legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs', 'cmaps', 'standard_fonts', 'wasm',
      'iccs', 'image_decoders', 'package.json', 'LICENSE'].map(name => 'node_modules/pdfjs-dist/' + name),
  ]
  for (const file of required) {
    assert.ok(fs.existsSync(path.join(targetDir, file)), file)
  }
  for (const file of [
    'licenses/upstream', 'docs/images', 'docs/upgrade-round8', 'docs/upgrade-14-seats', 'docs/releases',
    'docs/verification', 'README.md', 'ENGINE_CAPABILITIES.md', 'PLUGIN_SPEC.md', 'CHANGELOG.md', 'SECURITY.md',
    ...['typescript', 'react', 'react-dom', 'react-markdown', 'scheduler', 'csstype', '@xterm', 'katex', '@types',
      'pdfjs-dist/build', 'pdfjs-dist/types', 'pdfjs-dist/web', 'pdfjs-dist/legacy/web'].map(name => 'node_modules/' + name),
  ]) assert.ok(!fs.existsSync(path.join(targetDir, file)), file)
  const recipes = JSON.parse(fs.readFileSync(path.join(targetDir, 'engine-downloads.json'), 'utf8'))
  for (const recipe of recipes.entries.filter(item => item.dependencyLock)) {
    const lock = fs.readFileSync(path.join(targetDir, recipe.dependencyLock))
    assert.equal(createHash('sha256').update(lock).digest('hex'), recipe.dependencyLockSha256)
  }
  const base = fs.realpathSync(targetDir) + path.sep
  const entries = fs.readdirSync(targetDir, { recursive: true, withFileTypes: true })
  let bytes = 0
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name)
    assert.doesNotMatch(entry.name, /^(?:\.env|\.git$|\.aexus-bot$|__pycache__$|workspaces$|test-results$|upgrade-round\d+$)|\.tar\.gz$/)
    if (entry.isFile()) bytes += fs.statSync(file).size
    if (entry.isSymbolicLink()) assert.ok(fs.realpathSync(file).startsWith(base), file)
    if (process.platform === 'darwin' && entry.isFile()) {
      assert.doesNotMatch(entry.name, /\.(exe|dll|so|pdb)$/i)
      if (entry.name.endsWith('.node') || entry.name === 'spawn-helper') {
        execFileSync('lipo', [file, '-verify_arch', process.arch === 'x64' ? 'x86_64' : process.arch])
      }
    }
  }
  console.log('Embedded runtime bytes', bytes)
  if (process.platform === 'darwin' && process.arch === 'arm64') assert.ok(bytes < 130_000_000)
  const options = { cwd: targetDir, env: { ...process.env, NODE_PATH: '', ELECTRON_RUN_AS_NODE: '1' }, timeout: 10000 }
  execFileSync(nodeBin, ['-e', `
    const canvas = require('@napi-rs/canvas').createCanvas(32, 32)
    canvas.getContext('2d').fillRect(0, 0, 16, 16)
    if (canvas.toBuffer('image/png').readUInt32BE(0) !== 0x89504e47) throw Error('Canvas PNG failed')
  `], options)
  if (process.platform !== 'win32') {
    fs.accessSync(path.join(targetDir, 'bin/agents'), fs.constants.X_OK)
    execFileSync(nodeBin, ['-e', `
      const pty = require('node-pty').spawn('/bin/echo', ['staged-pty'], { cwd: process.cwd() })
      let output = ''
      pty.onData(data => output += data)
      pty.onExit(({exitCode}) => {
        if (exitCode !== 0 || !output.includes('staged-pty')) throw Error('PTY failed')
      })
    `], options)
  }
  console.log('PASS portable server, production dependencies, host binaries, symlinks and PTY')
  for (const suite of ['embedded-server-test.mjs', 'embedded-acceptance-test.mjs']) {
    execFileSync(process.execPath, [path.join(import.meta.dirname, suite), targetDir, nodeBin],
      { stdio: 'inherit', timeout: 90000 })
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
