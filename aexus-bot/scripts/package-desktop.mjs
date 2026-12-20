import path from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import spawn from 'cross-spawn'

const root = path.resolve(import.meta.dirname, '..')

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const MACHO_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca])

export function isMachOFile(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(4)
    const n = fs.readSync(fd, buf, 0, 4, 0)
    if (n < 4) return false
    return MACHO_MAGICS.has(buf.readUInt32BE(0)) || MACHO_MAGICS.has(buf.readUInt32LE(0))
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

export function hasMacSigningIdentity({ pkg, env = process.env, argv = process.argv } = {}) {
  for (let i = argv.length - 1; i >= 0; i--) {
    const arg = argv[i]
    if (arg.startsWith('--config.mac.identity=') || arg.startsWith('-c.mac.identity=')) {
      const val = arg.slice(arg.indexOf('=') + 1).trim()
      return Boolean(val && val !== '-' && val.toLowerCase() !== 'null' && val.toLowerCase() !== 'false')
    }
  }
  const cscLink = typeof env.CSC_LINK === 'string' ? env.CSC_LINK.trim() : ''
  if (cscLink) return true
  const cscName = typeof env.CSC_NAME === 'string' ? env.CSC_NAME.trim() : ''
  if (cscName && cscName !== '-' && cscName.toLowerCase() !== 'null' && cscName.toLowerCase() !== 'false') {
    return true
  }
  const pkgIdentity = pkg?.build?.mac?.identity
  if (
    typeof pkgIdentity === 'string' &&
    pkgIdentity.trim() !== '' &&
    pkgIdentity.trim() !== '-' &&
    pkgIdentity.trim().toLowerCase() !== 'null' &&
    pkgIdentity.trim().toLowerCase() !== 'false'
  ) {
    return true
  }
  return false
}

export function shouldAdHocSignMac({ platform, development = false, pkg, env = process.env, argv = process.argv } = {}) {
  if (platform !== 'mac') return false
  if (development) return true
  return !hasMacSigningIdentity({ pkg, env, argv })
}

// Surgical Mach-O-only sequential ad-hoc signer: avoids @electron/osx-sign signing 400+ non-Mach-O
// assets (app.asar, images, .pak) which triggers macOS syspolicyd process storms and desktop freezes.
export function signMacAppSafely(appPath, entitlementsPath) {
  const contentsDir = path.join(appPath, 'Contents')
  const targets = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        if (full.endsWith('.framework') || full.endsWith('.app')) targets.push(full)
      } else if (entry.isFile() && isMachOFile(full)) {
        targets.push(full)
      }
    }
  }
  walk(contentsDir)
  // Sign deepest nested binaries/bundles first, strictly sequentially with gentle pacing for syspolicyd.
  targets.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length)
  for (const target of targets) {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', target], { stdio: 'pipe' })
    sleepSync(25)
  }
  const appSignArgs = ['--force', '--sign', '-', '--timestamp=none']
  if (entitlementsPath && fs.existsSync(entitlementsPath)) appSignArgs.push('--entitlements', entitlementsPath)
  appSignArgs.push(appPath)
  execFileSync('/usr/bin/codesign', appSignArgs, { stdio: 'pipe' })
  execFileSync('/usr/bin/codesign', ['--verify', appPath], { stdio: 'pipe' })
  console.log(`Signed ${targets.length + 1} Mach-O binaries/bundles sequentially (0 non-Mach-O assets touched)`)
}

export function packageDesktop({
  rootDir = root,
  argv = process.argv,
  env = process.env,
  processPlatform = process.platform,
  processArch = process.arch,
  execPath = process.execPath,
  runFn,
  signFn = signMacAppSafely,
} = {}) {
  const development = argv.includes('--development')
  const directory = argv.includes('--dir')
  const platform = argv.includes('--win')
    ? 'win'
    : argv.includes('--linux')
      ? 'linux'
      : argv.includes('--mac')
        ? 'mac'
        : processPlatform === 'darwin'
          ? 'mac'
          : processPlatform === 'win32'
            ? 'win'
            : 'linux'
  const run =
    runFn ??
    ((command, args, extraEnv = {}) => {
      const result = spawn.sync(command, args, { cwd: rootDir, stdio: 'inherit', env: { ...env, ...extraEnv } })
      if (result.error) throw result.error
      if (result.status !== 0) process.exit(result.status ?? 1)
    })

  const nativePlatform = processPlatform === 'darwin' ? 'mac' : processPlatform === 'win32' ? 'win' : 'linux'
  if (platform !== nativePlatform) {
    throw Error(
      'Build the desktop package on its target OS so native engine and terminal dependencies match; use the platform CI runner.',
    )
  }
  // Clean any leftover release directory from prior builds before creating fresh artifacts.
  fs.rmSync(path.join(rootDir, 'release'), { recursive: true, force: true })
  run(execPath, ['scripts/release-check.mjs', ...(development ? ['--technical'] : [])])
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  const review = JSON.parse(fs.readFileSync(path.join(rootDir, 'licenses/release-review.json'), 'utf8'))
  fs.mkdirSync(path.join(rootDir, 'build'), { recursive: true })
  fs.writeFileSync(
    path.join(rootDir, 'build/DISTRIBUTION.json'),
    JSON.stringify(
      {
        version: pkg.version,
        platform: processPlatform,
        arch: processArch,
        candidate: development,
        plugins: JSON.parse(fs.readFileSync(path.join(rootDir, 'plugins.lock.json'), 'utf8')).plugins,
        pendingReviews: review.reviews.filter((item) => item.status !== 'approved').map((item) => item.id),
      },
      null,
      2,
    ) + '\n',
  )
  run(execPath, ['scripts/build-icon.mjs'])
  // A private candidate bypasses only pending redistribution reviews, not portability.
  run(execPath, ['scripts/build-plugins.mjs', '--release'])
  run('npx', ['--no-install', 'electron-vite', 'build'], { AEXUS_BOT_RELEASE: '1' })
  // Do not ship a developer-specific global CLI wrapper; regenerate a portable one.
  fs.mkdirSync(path.join(rootDir, 'build/cli'), { recursive: true })
  const cliRoot = path.join(rootDir, 'build/cli')
  for (const name of ['agents', 'agents.cmd', 'aexus-bot', 'aexus-bot.cmd', 'avalon', 'avalon.cmd', 'anexus', 'anexus.cmd']) {
    fs.rmSync(path.join(cliRoot, name), { force: true })
  }
  if (platform === 'win') {
    for (const name of ['agents.cmd', 'aexus-bot.cmd', 'avalon.cmd', 'anexus.cmd']) {
      fs.writeFileSync(
        path.join(cliRoot, name),
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%~dp0..\\..\\Avalon.exe" "%~dp0..\\app.asar\\bin\\agents" %*\r\n'.replace(
          'Avalon.exe',
          pkg.productName + '.exe',
        ),
      )
    }
  } else {
    const program = platform === 'mac' ? '$ROOT/MacOS/' + pkg.productName : '$ROOT/aexus-bot'
    const script = platform === 'mac' ? '$ROOT/Resources/app.asar/bin/agents' : '$ROOT/resources/app.asar/bin/agents'
    const cli = `#!/bin/sh\nROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"\nexec env ELECTRON_RUN_AS_NODE=1 "${program}" "${script}" "$@"\n`
    for (const name of ['agents', 'aexus-bot', 'avalon', 'anexus']) {
      fs.writeFileSync(path.join(cliRoot, name), cli, { mode: 0o755 })
    }
  }
  const nativeOptions = []
  const useAdHocMacSigning = shouldAdHocSignMac({ platform, development, pkg, env, argv })
  // Skip @electron/osx-sign when no Developer ID identity is configured (or on local macOS dev builds)
  // and run our surgical Mach-O-only sequential signer below so Apple Silicon never gets unsigned binaries.
  if (useAdHocMacSigning) nativeOptions.push('--config.mac.identity=null')
  if (platform === 'win') {
    // node-pty 1.1 uses N-API prebuilds. Verify the actual Electron runtime before
    // skipping the redundant rebuild; a missing or incompatible module stops packaging.
    run(path.join(rootDir, 'node_modules/electron/dist/electron.exe'), [path.join(rootDir, 'scripts/check-desktop-native.cjs')], {
      ELECTRON_RUN_AS_NODE: '1',
    })
    nativeOptions.push('--config.npmRebuild=false')
  }
  // Packaging never publishes implicitly when CI is set; publication is a separate action.
  if (useAdHocMacSigning) {
    // Stage unpacked .app first, run our surgical Mach-O-only sequential ad-hoc signer, then
    // package the already-signed .app into .dmg/.zip (when not --dir) so Apple Silicon never
    // receives unsigned Mach-O binaries inside the installer.
    run('npx', ['--no-install', 'electron-builder', '--mac', '--publish', 'never', ...nativeOptions, '--dir'])
    const appName = pkg.productName + '.app'
    const archDir = path.join(rootDir, 'release', processArch === 'arm64' ? 'mac-arm64' : 'mac')
    const builtApp = path.join(archDir, appName)
    if (fs.existsSync(builtApp)) {
      signFn(builtApp, path.join(rootDir, 'build/entitlements.mac.plist'))
    }
    if (!directory && fs.existsSync(builtApp)) {
      run('npx', ['--no-install', 'electron-builder', '--mac', '--publish', 'never', ...nativeOptions, '--prepackaged', builtApp])
      fs.rmSync(archDir, { recursive: true, force: true })
    }
  } else {
    run('npx', ['--no-install', 'electron-builder', '--' + platform, '--publish', 'never', ...nativeOptions, ...(directory ? ['--dir'] : [])])
  }
  return { platform, development, directory, useAdHocMacSigning }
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
  packageDesktop()
}
