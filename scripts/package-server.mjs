import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { create as tar } from 'tar'
import spawn from 'cross-spawn'
import { root } from './source-files.mjs'

export const APPROVED_SERVER_OUTPUTS = [
  'out/main/daemon.js',
  'out/main/asset-index-worker.js',
  'out/main/message-index-worker.js',
  'out/main/library-search-worker.js',
  'out/main/plugin-worker.js',
  'out/renderer/index.html',
]

export const SERVER_REQUIRED_RESOURCES = [
  'out/main/daemon.js',
  'out/main/asset-index-worker.js',
  'out/main/message-index-worker.js',
  'out/main/library-search-worker.js',
  'out/main/plugin-worker.js',
  'out/renderer',
  'resources/preview-worker',
  'bin',
  'build/plugins',
  'Modules/Tunnel',
  'docs',
  'licenses',
  'README.md',
  'API.md',
  'PERMISSIONS.md',
  'ARCHITECTURE.md',
  'ENGINE_CAPABILITIES.md',
  'PLUGIN_SPEC.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'LICENSING.md',
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'engine-downloads.json',
  'plugins.lock.json',
  'package-lock.json',
]

export const SERVER_OPTIONAL_RESOURCES = ['resources/news-briefing']

export function resolveServerStagedResources(rootDir = root) {
  return [
    ...SERVER_REQUIRED_RESOURCES,
    ...SERVER_OPTIONAL_RESOURCES.filter((relative) => fs.existsSync(path.join(rootDir, relative))),
  ]
}

export function copyServerResource(relative, rootDir = root, stageDir) {
  const source = path.join(rootDir, relative)
  const target = path.join(stageDir, relative)
  if (!fs.existsSync(source)) throw Error('Required server resource is missing: ' + relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.cpSync(source, target, {
    recursive: true,
    filter: (file) => {
      const name = path.basename(file)
      if (
        ['.git', '.tunnel', '.aexus-bot', 'workspaces', '__pycache__', '.DS_Store', 'artifacts', 'test-results'].includes(
          name,
        ) ||
        name.startsWith('._') ||
        name.startsWith('.env')
      ) {
        return false
      }
      if (relative === 'Modules/Tunnel' && path.dirname(file) === path.join(source, 'profiles') && fs.statSync(file).isFile()) {
        return name.endsWith('.example.json')
      }
      return true
    },
  })
}

export function stageServerResources(rootDir = root, stageDir, staged = resolveServerStagedResources(rootDir)) {
  for (const relative of staged) {
    copyServerResource(relative, rootDir, stageDir)
  }
  return staged
}

export function prepareServerDirectory({ rootDir = root, stage, skipBuild, resources, rendererOnly = [] }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  function run(command, args, cwd = rootDir) {
    const result = spawn.sync(command, args, { cwd, stdio: 'inherit', env: process.env })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error(`${command} ${args.join(' ')} failed (${result.status})`)
  }
  if (skipBuild && /require\(["']\.\/chunks\//.test(fs.readFileSync(path.join(rootDir, 'out/main/daemon.js'), 'utf8'))) {
    throw Error('--skip-build requires the standalone Node build; run build:server first, not only the Electron build')
  }
  if (!skipBuild) {
    run(process.execPath, ['scripts/build-plugins.mjs', '--release'])
    run(process.execPath, ['scripts/build-server.mjs'])
    run('npx', ['--no-install', 'vite', 'build', '--config', 'vite.web.config.ts'])
  }
  const plugins = JSON.parse(fs.readFileSync(path.join(rootDir, 'plugins.lock.json'), 'utf8')).plugins
  for (const file of APPROVED_SERVER_OUTPUTS) {
    if (!fs.existsSync(path.join(rootDir, file))) throw Error('Missing standalone server build: ' + file)
  }
  if (!plugins.length) fs.mkdirSync(path.join(rootDir, 'build/plugins'), { recursive: true })
  for (const plugin of plugins) {
    const directory = path.join(rootDir, 'build/plugins', plugin.directory)
    if (fs.existsSync(path.join(directory, 'source-location.json'))) {
      throw Error('Server distribution requires portable plugins; run build:plugins:release first')
    }
    if (!fs.existsSync(path.join(directory, 'aexus-bot.plugin.json'))) {
      throw Error('Required built plugin is missing: ' + plugin.directory)
    }
  }
  fs.mkdirSync(stage, { recursive: true })
  stageServerResources(rootDir, stage, resources)
  // Let npm omit the renderer's private dependency tree, retaining anything shared with Core.
  for (const name of rendererOnly) {
    pkg.devDependencies[name] = pkg.dependencies[name]
    delete pkg.dependencies[name]
  }
  fs.writeFileSync(
    path.join(stage, 'package.json'),
    JSON.stringify(
      {
        ...pkg,
        private: true,
        main: 'out/main/daemon.js',
        scripts: {
          start: 'node bin/agents serve --web',
          serve: 'node bin/agents serve',
          token: 'node bin/agents web token',
        },
      },
      null,
      2,
    ) + '\n',
  )
  run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], stage)
  return { pkg, plugins }
}

export async function packageServer({ argv = process.argv, rootDir = root } = {}) {
  const development = argv.includes('--development')
  const skipBuild = argv.includes('--skip-build')
  for (const arg of argv.slice(2)) {
    if (!['--development', '--skip-build'].includes(arg)) throw Error('Unknown option: ' + arg)
  }
  const version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version
  const name = `Aexus-Bot-${version}-server-${process.platform}-${process.arch}${development ? '-candidate' : ''}`
  const output = path.join(rootDir, 'release')
  const stage = path.join(rootDir, '.dist', name)
  const check = spawn.sync(process.execPath, ['scripts/release-check.mjs', ...(development ? ['--technical'] : [])], {
    cwd: rootDir, stdio: 'inherit',
  })
  if (check.status !== 0) throw check.error ?? Error('Server release check failed')
  fs.mkdirSync(output, { recursive: true })
  fs.rmSync(stage, { recursive: true, force: true })
  const { pkg, plugins } = prepareServerDirectory({ rootDir, stage, skipBuild })
  if (process.platform === 'win32') {
    const check = spawn.sync(process.execPath, ['-e', "require('node-pty')"], { cwd: stage, stdio: 'inherit' })
    if (check.status !== 0) throw Error('Windows server package requires a working node-pty / ConPTY binary')
  }
  fs.writeFileSync(
    path.join(stage, 'RUN_SERVER.txt'),
    [
      `Aexus Bot ${pkg.version} — ${process.platform}/${process.arch}`,
      'Requires a supported Node runtime (see package.json). This archive does not bundle Node.',
      'Start: node bin/agents serve --web --port 5151',
      'In another terminal: node bin/agents web token',
      'Open http://127.0.0.1:5151; use HTTPS or SSH forwarding for another computer.',
      'Cloud Hosts live inside Library; News channels live inside News. Workspaces default to the configured Core data directory.',
      'No credentials, browser profiles, running tasks or user workspaces are included.',
      development ? 'PRIVATE CANDIDATE: redistribution reviews remain pending; do not publish.' : 'See LICENSING.md for the distribution licenses.',
      'Complete matching sources: use the source archive produced from the same checkout.',
    ].join('\n') + '\n',
  )
  const review = JSON.parse(fs.readFileSync(path.join(rootDir, 'licenses/release-review.json'), 'utf8'))
  fs.writeFileSync(
    path.join(stage, 'DISTRIBUTION.json'),
    JSON.stringify(
      {
        version: pkg.version,
        platform: process.platform,
        arch: process.arch,
        candidate: development,
        plugins,
        pendingReviews: review.reviews.filter((r) => r.status !== 'approved').map((r) => r.id),
      },
      null,
      2,
    ) + '\n',
  )
  const archive = path.join(output, name + '.tar.gz')
  await tar({ cwd: path.dirname(stage), file: archive, gzip: true, portable: true }, [name])
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk)
  const sha256 = hash.digest('hex')
  fs.writeFileSync(archive + '.sha256', sha256 + '  ' + path.basename(archive) + '\n')
  console.log(
    JSON.stringify(
      { archive, sha256, bytes: fs.statSync(archive).size, plugins: plugins.map((p) => p.directory), candidate: development },
      null,
      2,
    ),
  )
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false
  const self = fileURLToPath(metaUrl)
  if (path.resolve(process.argv[1]) === self) return true
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(self)
  } catch {
    return false
  }
}

if (isMainModule(import.meta.url)) {
  await packageServer()
}
