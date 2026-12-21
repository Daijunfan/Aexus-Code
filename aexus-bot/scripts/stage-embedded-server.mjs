import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import spawn from 'cross-spawn'
import { prepareServerDirectory, resolveServerStagedResources } from './package-server.mjs'
import { root } from './source-files.mjs'

// Vite already includes these in out/renderer. Core still uses unified/remark,
// and the MOBI reader needs fflate even though the daemon never imports it directly.
const rendererOnly = ['@xterm/addon-fit', '@xterm/xterm', 'katex', 'react', 'react-dom', 'react-markdown']

function embeddedResources() {
  // Read the same coreDocuments tuples checked by test/coverage-test.mjs.
  const source = fs.readFileSync(path.join(root, 'src/main/api-documents.ts'), 'utf8')
  const documents = Array.from(source.matchAll(/\[\s*['"]core\/[^'"]+['"]\s*,\s*['"]([^'"]+\.md)['"]/g), m => m[1])
  if (!documents.includes('API.md')) throw Error('Missing Core document catalog')
  return [
    ...resolveServerStagedResources().filter(file => file !== 'docs' && file !== 'licenses' && !file.endsWith('.md')),
    ...documents,
    'docs/managers',
    'THIRD_PARTY_NOTICES.md',
    'LICENSING.md',
    ...fs.readdirSync(path.join(root, 'licenses')).filter(name => name.endsWith('.txt')).map(name => 'licenses/' + name),
    'licenses/engines', // dependency locks verified by the engine installer
  ]
}

// npm packages can carry prebuilds for every OS, including extensionless helpers.
function foreignBinary(file) {
  const header = Buffer.alloc(64)
  const fd = fs.openSync(file, 'r')
  try {
    if (fs.readSync(fd, header) < 4) return false
    const magic = header.readUInt32BE()
    if (magic === 0x7f454c46) {
      return process.platform !== 'linux' || header.readUInt16LE(18) !== { x64: 62, arm64: 183, arm: 40, ia32: 3 }[process.arch]
    }
    if (header.readUInt16BE() === 0x4d5a) {
      if (process.platform !== 'win32') return true
      fs.readSync(fd, header, 0, 6, header.readUInt32LE(60))
      return header.readUInt16LE(4) !== { x64: 0x8664, arm64: 0xaa64, ia32: 0x14c }[process.arch]
    }
    if ([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic)) {
      return process.platform !== 'darwin' ||
        !execFileSync('lipo', ['-archs', file], { encoding: 'utf8' }).trim().split(/\s+/).includes(process.arch === 'x64' ? 'x86_64' : process.arch)
    }
    return false
  } finally {
    fs.closeSync(fd)
  }
}

function prune(stage) {
  // The preview worker imports legacy/build/pdf.mjs and its sibling worker.
  // Keep the resource directories used by PDF.js font, image and WASM factories.
  for (const name of ['@types', 'pdfjs-dist/build', 'pdfjs-dist/web', 'pdfjs-dist/types', 'pdfjs-dist/legacy/web']) {
    fs.rmSync(path.join(stage, 'node_modules', name), { recursive: true, force: true })
  }
  const prebuilds = path.join(stage, 'node_modules/node-pty/prebuilds')
  if (fs.existsSync(prebuilds)) {
    for (const platform of fs.readdirSync(prebuilds)) {
      if (platform !== `${process.platform}-${process.arch}`) fs.rmSync(path.join(prebuilds, platform), { recursive: true })
    }
  }
  const links = []
  const base = fs.realpathSync(stage) + path.sep
  for (const entry of fs.readdirSync(stage, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name)
    if (entry.isSymbolicLink()) links.push(file)
    else if (entry.isFile() && (entry.name === '.DS_Store' || entry.name.startsWith('.env') || foreignBinary(file))) {
      fs.unlinkSync(file)
    } else if (entry.isFile() && entry.name === 'spawn-helper') {
      fs.chmodSync(file, 0o755)
    }
  }
  for (const link of links) {
    if (!fs.existsSync(link) || !fs.realpathSync(link).startsWith(base)) fs.unlinkSync(link)
  }
}

function verifyNative(stage, nodeBin) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' }
  const run = (code) => execFileSync(nodeBin, ['-e', code], { cwd: stage, env, encoding: 'utf8' })
  const versions = JSON.parse(run('console.log(JSON.stringify(process.versions))'))
  const probe = `
    const fs = require('node:fs')
    const path = require('node:path')
    const { builtinModules } = require('node:module')
    const builtins = new Set(builtinModules.flatMap((m) => [m, 'node:' + m]))
    for (const name of ['node-pty', '@napi-rs/canvas']) {
      if (!require.resolve(name).startsWith(process.cwd() + path.sep)) throw Error('Missing staged ' + name)
    }
    const daemonCode = fs.readFileSync(path.join(process.cwd(), 'out/main/daemon.js'), 'utf8')
    const reqs = new Set()
    for (const match of daemonCode.matchAll(/\\brequire\\(\\s*['"]([^'"]+)['"]\\s*\\)/g)) {
      const spec = match[1]
      if (builtins.has(spec) || spec === 'electron') continue
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const resolvedLocal = path.resolve(process.cwd(), 'out/main', spec)
        if (!fs.existsSync(resolvedLocal) && !fs.existsSync(resolvedLocal + '.js') && !fs.existsSync(resolvedLocal + '.cjs')) {
          throw Error('Missing staged local module from daemon.js: ' + spec)
        }
        continue
      }
      reqs.add(spec)
    }
    for (const spec of reqs) {
      const resolved = require.resolve(spec)
      if (!resolved.startsWith(process.cwd() + path.sep)) {
        throw Error('External daemon.js dependency did not resolve inside staged tree: ' + spec)
      }
    }
    require('node-pty')
    require('@napi-rs/canvas').createCanvas(1, 1).getContext('2d')
  `
  try {
    run(probe)
  } catch {
    const rebuild = spawn.sync('npm', ['rebuild', '--omit=dev', 'node-pty', '@napi-rs/canvas'], {
      cwd: stage, stdio: 'inherit',
      env: {
        ...env, npm_config_build_from_source: 'true', npm_config_target: versions.electron ?? versions.node,
        ...(versions.electron && { npm_config_runtime: 'electron', npm_config_disturl: 'https://electronjs.org/headers' }),
      },
    })
    if (rebuild.status !== 0) throw rebuild.error ?? Error('Native dependency rebuild failed')
    prune(stage)
    run(probe)
  }
  console.log(`Verified node-pty and @napi-rs/canvas with Node ${versions.node}, ABI ${versions.modules}`)
}

export async function stageEmbeddedServer({ targetDir, skipBuild = false, nodeBin }) {
  if (!targetDir) throw Error('Missing --target <dir>')
  const target = path.resolve(targetDir)
  if (fs.existsSync(target) && fs.readdirSync(target).length) {
    const manifest = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'))
    if (manifest.name !== 'aexus-bot' || manifest.main !== 'out/main/daemon.js') {
      throw Error('Refusing to replace a non-staging directory')
    }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const stage = fs.mkdtempSync(target + '.stage-')
  try {
    prepareServerDirectory({ stage, skipBuild, resources: embeddedResources(), rendererOnly })
    prune(stage)
    if (nodeBin) verifyNative(stage, path.resolve(nodeBin))
    fs.rmSync(target, { recursive: true, force: true })
    fs.renameSync(stage, target)
    return target
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, 'skip-build': { type: 'boolean' }, 'node-bin': { type: 'string' },
  } })
  await stageEmbeddedServer({ targetDir: values.target, skipBuild: values['skip-build'], nodeBin: values['node-bin'] })
}
