import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { installApp, parseInstallCliArgs, runningApp, runningAppPids } from '../scripts/install-app.mjs'
import {
  hasMacSigningIdentity,
  isMachOFile,
  packageDesktop,
  shouldAdHocSignMac,
  signMacAppSafely,
} from '../scripts/package-desktop.mjs'
import {
  SERVER_OPTIONAL_RESOURCES,
  SERVER_REQUIRED_RESOURCES,
  resolveServerStagedResources,
  stageServerResources,
} from '../scripts/package-server.mjs'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')
const repoRoot = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r5-11-'))

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

async function createMockAppBundle(appPath, version, id = 'com.aexusbot.app') {
  const contentDir = fs.mkdtempSync(path.join(temp, `asar-src-${version}-`))
  fs.mkdirSync(path.join(contentDir, 'out/renderer/assets'), { recursive: true })
  fs.mkdirSync(path.join(contentDir, 'out/main'), { recursive: true })
  fs.writeFileSync(
    path.join(contentDir, 'out/renderer/index.html'),
    '<!doctype html><div id="root"></div><script src="./assets/app.js"></script>',
  )
  fs.writeFileSync(path.join(contentDir, 'out/renderer/assets/app.js'), `window.__version=${JSON.stringify(version)};`)
  fs.writeFileSync(path.join(contentDir, 'out/main/daemon.js'), '// mock daemon\n')
  fs.mkdirSync(path.join(appPath, 'Contents/Resources'), { recursive: true })
  fs.mkdirSync(path.join(appPath, 'Contents/MacOS'), { recursive: true })
  fs.writeFileSync(
    path.join(appPath, 'Contents/Info.plist'),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
  )
  await asar.createPackage(contentDir, path.join(appPath, 'Contents/Resources/app.asar'))
}

const children = []
function trackChild(child) {
  children.push(child)
  return child
}

try {
  // =========================================================================
  // 1. R5-PKG-02a: runningAppPids / runningApp detect ASAR node daemons
  // =========================================================================
  {
    const mockTarget = '/tmp/r5-11-demo/Aexus Bot.app'
    const syntheticPs = [
      `  41001 /opt/homebrew/bin/node ${mockTarget}/Contents/Resources/app.asar/out/main/daemon.js --serve`,
      `  41002 ${mockTarget}/Contents/MacOS/Aexus Bot`,
      `  41003 /opt/homebrew/bin/node /chroot${mockTarget}/Contents/Resources/app.asar/out/main/daemon.js`,
      `  41004 /opt/homebrew/bin/node scripts/install-app.mjs --target "${mockTarget}"`,
      `  ${process.pid} /opt/homebrew/bin/node ${mockTarget}/Contents/Resources/app.asar/out/main/self.js`,
    ].join('\n')

    const pids = runningAppPids(mockTarget, syntheticPs)
    assert.deepEqual(pids, [41001, 41002], 'runningAppPids must match ASAR node daemon + MacOS binary without false positives')
    const cmds = runningApp(mockTarget, syntheticPs)
    assert.equal(cmds.length, 2, 'runningApp must return matching command lines excluding current pid and false prefixes')
    pass('R5-PKG-02: runningAppPids & runningApp match ASAR node daemons and reject non-Contents/ or prefix collisions')
  }

  // Live process check (macOS): spawn a real node daemon referencing <target>/Contents/Resources/app.asar/out/main/daemon.js
  if (process.platform === 'darwin') {
    const liveDir = path.join(temp, 'live-daemon-case')
    const target = path.join(liveDir, 'Aexus Bot.app')
    const source = path.join(liveDir, 'candidate.app')
    const home = path.join(liveDir, 'home')
    fs.mkdirSync(home, { recursive: true })
    await createMockAppBundle(target, '1.0.0')
    await createMockAppBundle(source, '1.0.1')

    const fakeDaemonArg = path.join(target, 'Contents/Resources/app.asar/out/main/daemon.js')
    const daemonChild = trackChild(
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', fakeDaemonArg], {
        stdio: 'ignore',
      }),
    )
    await new Promise((resolve) => daemonChild.once('spawn', resolve))

    assert.ok(
      runningAppPids(target).includes(daemonChild.pid),
      'runningAppPids must detect a live node process executing from Contents/Resources/app.asar',
    )
    assert.throws(
      () => installApp({ source, target, home, force: false }),
      /Running applications cannot be replaced/,
      'installApp without force must refuse replacing bundle when an ASAR node daemon is active',
    )

    const exited = new Promise((resolve) => daemonChild.once('exit', resolve))
    const res = installApp({ source, target, home, force: true })
    await exited
    assert.equal(res.version, '1.0.1')
    assert.equal(runningAppPids(target).includes(daemonChild.pid), false)
    pass('R5-PKG-02: installApp detects live ASAR node daemon and terminates it cleanly under --force')
  }

  // =========================================================================
  // 2. R5-PKG-02b: CLI parser handles --source=<val>, rejects missing values cleanly
  // =========================================================================
  {
    assert.deepEqual(parseInstallCliArgs(['--source=/tmp/a.app']), {
      source: '/tmp/a.app',
      target: undefined,
      force: false,
    })
    assert.deepEqual(parseInstallCliArgs(['--source=/tmp/a.app', '--target=/tmp/b.app', '--force']), {
      source: '/tmp/a.app',
      target: '/tmp/b.app',
      force: true,
    })
    assert.throws(() => parseInstallCliArgs([]), /Usage: npm run install:mac/)
    assert.throws(() => parseInstallCliArgs(['--source']), /Missing value for --source/)
    assert.throws(() => parseInstallCliArgs(['--source=']), /Missing value for --source/)
    assert.throws(() => parseInstallCliArgs(['--source', '--force']), /Missing value for --source/)
    assert.throws(() => parseInstallCliArgs(['--source', '/tmp/a.app', '--target']), /Missing value for --target/)
    assert.throws(() => parseInstallCliArgs(['--source', '/tmp/a.app', '--target=']), /Missing value for --target/)
    assert.throws(() => parseInstallCliArgs(['--source', '/tmp/a.app', '--unknown']), /Unknown option: --unknown/)

    const isolatedHome = path.join(temp, 'cli-home')
    fs.mkdirSync(isolatedHome, { recursive: true })
    const installScript = path.join(repoRoot, 'scripts/install-app.mjs')

    const missingSourceRun = spawnSync(process.execPath, [installScript, '--source'], {
      encoding: 'utf8',
      env: { ...process.env, AEXUS_BOT_HOME: isolatedHome },
    })
    assert.equal(missingSourceRun.status, 1, 'CLI must exit with code 1 when --source value is missing')
    assert.match(missingSourceRun.stderr, /Missing value for --source/)
    assert.doesNotMatch(missingSourceRun.stderr, /TypeError/, 'CLI must not throw path.resolve TypeError')

    const missingTargetRun = spawnSync(process.execPath, [installScript, '--source=/tmp/x.app', '--target'], {
      encoding: 'utf8',
      env: { ...process.env, AEXUS_BOT_HOME: isolatedHome },
    })
    assert.equal(missingTargetRun.status, 1, 'CLI must exit with code 1 when --target value is missing')
    assert.match(missingTargetRun.stderr, /Missing value for --target/)
    assert.doesNotMatch(missingTargetRun.stderr, /TypeError/)

    if (process.platform === 'darwin') {
      const cliDir = path.join(temp, 'cli-equals-install')
      const cliSource = path.join(cliDir, 'candidate.app')
      const cliTarget = path.join(cliDir, 'Aexus Bot.app')
      await createMockAppBundle(cliSource, '2.1.0')
      const okRun = spawnSync(
        process.execPath,
        [installScript, `--source=${cliSource}`, `--target=${cliTarget}`],
        {
          encoding: 'utf8',
          env: { ...process.env, AEXUS_BOT_HOME: isolatedHome },
        },
      )
      assert.equal(okRun.status, 0, `CLI --source= / --target= failed: ${okRun.stderr}`)
      const parsedOut = JSON.parse(okRun.stdout)
      assert.equal(parsedOut.version, '2.1.0')
      assert.equal(fs.existsSync(cliTarget), true)
      assert.equal(fs.existsSync(cliSource), false)
    }
    pass('R5-PKG-02: install-app.mjs CLI parser supports --flag=value and rejects missing flag values cleanly without TypeError')
  }

  // =========================================================================
  // 3. R5-PKG-02c: Symlinked --source & lsregister -u on replaced legacy apps
  // =========================================================================
  if (process.platform === 'darwin') {
    const symDir = path.join(temp, 'symlink-case')
    const realSource = path.join(symDir, 'staging', 'Aexus Bot.app')
    const symlinkSource = path.join(symDir, 'candidate-link.app')
    const target = path.join(symDir, 'apps', 'Aexus Bot.app')
    const legacyAvalon = path.join(symDir, 'apps', 'Avalon.app')
    const legacyAexus = path.join(symDir, 'apps', 'Aexus.app')
    const home = path.join(symDir, 'home')
    fs.mkdirSync(path.dirname(realSource), { recursive: true })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.mkdirSync(home, { recursive: true })

    await createMockAppBundle(target, '1.0.0')
    await createMockAppBundle(legacyAvalon, '0.9.0', 'com.' + 'agents' + 'company.app')
    await createMockAppBundle(legacyAexus, '0.9.5', 'com.aexusbot.app')
    await createMockAppBundle(realSource, '3.0.0')
    const expectedAsar = fs.readFileSync(path.join(realSource, 'Contents/Resources/app.asar'))
    fs.symlinkSync(realSource, symlinkSource)

    const lsCalls = []
    const result = installApp({
      source: symlinkSource,
      target,
      home,
      lsregister: (args) => {
        lsCalls.push(args)
      },
    })

    assert.equal(result.version, '3.0.0')
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false, 'Installed target must be a real bundle directory, not a symlink')
    assert.equal(fs.lstatSync(target).isDirectory(), true)
    const installedAsarPath = path.join(target, 'Contents/Resources/app.asar')
    assert.ok(fs.readFileSync(installedAsarPath).equals(expectedAsar), 'Installed ASAR bytes must match real source ASAR')
    const extractedHtml = asar.extractFile(installedAsarPath, 'out/renderer/index.html').toString('utf8')
    assert.ok(extractedHtml.includes('id="root"'), 'Installed ASAR must remain valid and extractable')

    assert.equal(fs.existsSync(symlinkSource), false, 'Symlinked source path must be cleaned up')
    assert.equal(fs.existsSync(realSource), false, 'Real source candidate bundle must be cleaned up')
    assert.equal(fs.existsSync(legacyAvalon), false, 'Replaced legacy Avalon.app must be removed')
    assert.equal(fs.existsSync(legacyAexus), false, 'Replaced legacy Aexus.app must be removed')

    const unregisteredPaths = lsCalls.filter((c) => c[0] === '-u').map((c) => c[1])
    const registeredPaths = lsCalls.filter((c) => c[0] === '-f').map((c) => c[1])
    assert.ok(unregisteredPaths.includes(path.resolve(legacyAvalon)), 'Replaced Avalon.app must be unregistered via lsregister -u')
    assert.ok(unregisteredPaths.includes(path.resolve(legacyAexus)), 'Replaced Aexus.app must be unregistered via lsregister -u')
    assert.equal(
      unregisteredPaths.includes(path.resolve(target)),
      false,
      'Newly installed target path must NEVER be passed to lsregister -u',
    )
    assert.ok(registeredPaths.includes(path.resolve(target)), 'Target bundle must be registered via lsregister -f')
    pass('R5-PKG-02: installApp handles symlinked --source cleanly and unregisters replaced legacy bundles via lsregister -u')
  }

  // =========================================================================
  // 4. R5-PKG-01: package-desktop.mjs signs non-`--development` mac builds without Developer ID
  // =========================================================================
  {
    const realPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    assert.equal(realPkg.build.mac.identity, null)

    assert.equal(hasMacSigningIdentity({ pkg: realPkg, env: {}, argv: ['node', 'package-desktop.mjs', '--mac'] }), false)
    assert.equal(
      shouldAdHocSignMac({
        platform: 'mac',
        development: false,
        pkg: realPkg,
        env: {},
        argv: ['node', 'package-desktop.mjs', '--mac'],
      }),
      true,
      'Non-development mac build without CSC_LINK / Developer ID must use ad-hoc Mach-O signing',
    )
    assert.equal(
      shouldAdHocSignMac({
        platform: 'mac',
        development: false,
        pkg: realPkg,
        env: { CSC_LINK: 'file:///certs/dev-id.p12' },
        argv: ['node', 'package-desktop.mjs', '--mac'],
      }),
      false,
      'Non-development mac build with CSC_LINK must delegate signing to electron-builder Developer ID',
    )
    assert.equal(
      shouldAdHocSignMac({
        platform: 'mac',
        development: false,
        pkg: { build: { mac: { identity: 'Developer ID Application: Example (TEAMID)' } } },
        env: {},
        argv: ['node', 'package-desktop.mjs', '--mac'],
      }),
      false,
      'Non-development mac build with non-null package.json mac.identity must delegate signing to electron-builder',
    )
    assert.equal(
      shouldAdHocSignMac({
        platform: 'linux',
        development: false,
        pkg: realPkg,
        env: {},
        argv: ['node', 'package-desktop.mjs', '--linux'],
      }),
      false,
    )

    // Exercise full packageDesktop() orchestration in an isolated temp fixture root
    const deskRoot = path.join(temp, 'desktop-pkg-fixture')
    fs.mkdirSync(path.join(deskRoot, 'licenses'), { recursive: true })
    fs.mkdirSync(path.join(deskRoot, 'build'), { recursive: true })
    fs.writeFileSync(
      path.join(deskRoot, 'package.json'),
      JSON.stringify({ name: 'aexus-bot', productName: 'Aexus Bot', version: '0.58.1', build: { mac: { identity: null } } }),
    )
    fs.writeFileSync(path.join(deskRoot, 'plugins.lock.json'), JSON.stringify({ plugins: [] }))
    fs.writeFileSync(path.join(deskRoot, 'licenses/release-review.json'), JSON.stringify({ reviews: [] }))
    fs.writeFileSync(path.join(deskRoot, 'build/entitlements.mac.plist'), '<plist version="1.0"><dict/></plist>')

    const runLog = []
    const signLog = []
    const outcome = packageDesktop({
      rootDir: deskRoot,
      argv: ['node', 'scripts/package-desktop.mjs', '--mac'],
      env: {},
      processPlatform: 'darwin',
      processArch: 'arm64',
      runFn: (cmd, args) => {
        runLog.push([cmd, ...args])
        if (cmd === 'npx' && args.includes('electron-builder') && args.includes('--dir')) {
          fs.mkdirSync(path.join(deskRoot, 'release/mac-arm64/Aexus Bot.app/Contents/MacOS'), { recursive: true })
        }
      },
      signFn: (appPath, entitlementsPath) => {
        signLog.push({ appPath, entitlementsPath })
      },
    })

    assert.equal(outcome.development, false)
    assert.equal(outcome.useAdHocMacSigning, true)
    assert.equal(signLog.length, 1, 'signMacAppSafely must run on non-development mac build when no Developer ID is configured')
    assert.equal(signLog[0].appPath, path.join(deskRoot, 'release/mac-arm64/Aexus Bot.app'))
    const builderCalls = runLog.filter((entry) => entry[0] === 'npx' && entry[2] === 'electron-builder')
    assert.equal(builderCalls.length, 2, 'Non-dir mac build must run --dir first, sign, then --prepackaged')
    assert.ok(builderCalls[0].includes('--dir') && builderCalls[0].includes('--config.mac.identity=null'))
    assert.ok(builderCalls[1].includes('--prepackaged') && builderCalls[1].includes('--config.mac.identity=null'))

    // Verify Developer ID build (with CSC_LINK) does not run ad-hoc signer
    const signedRunLog = []
    const signedSignLog = []
    const devIdOutcome = packageDesktop({
      rootDir: deskRoot,
      argv: ['node', 'scripts/package-desktop.mjs', '--mac'],
      env: { CSC_LINK: '/secure/dev-id.p12' },
      processPlatform: 'darwin',
      processArch: 'arm64',
      runFn: (cmd, args) => signedRunLog.push([cmd, ...args]),
      signFn: (appPath) => signedSignLog.push(appPath),
    })
    assert.equal(devIdOutcome.useAdHocMacSigning, false)
    assert.equal(signedSignLog.length, 0)
    const devIdBuilderCalls = signedRunLog.filter((entry) => entry[0] === 'npx' && entry[2] === 'electron-builder')
    assert.equal(devIdBuilderCalls.length, 1)
    assert.equal(devIdBuilderCalls[0].includes('--config.mac.identity=null'), false)

    // Verify real signMacAppSafely execution on a temp Mach-O bundle on macOS
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/true')) {
      const signBundle = path.join(temp, 'sign-verify', 'MiniTest.app')
      fs.mkdirSync(path.join(signBundle, 'Contents/MacOS'), { recursive: true })
      fs.mkdirSync(path.join(signBundle, 'Contents/Resources'), { recursive: true })
      const binDest = path.join(signBundle, 'Contents/MacOS/MiniTest')
      fs.copyFileSync('/usr/bin/true', binDest)
      fs.chmodSync(binDest, 0o755)
      fs.writeFileSync(path.join(signBundle, 'Contents/Resources/app.asar'), 'non-macho-payload')
      fs.writeFileSync(
        path.join(signBundle, 'Contents/Info.plist'),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.aexusbot.minitest</string><key>CFBundleExecutable</key><string>MiniTest</string><key>CFBundleName</key><string>MiniTest</string><key>CFBundleVersion</key><string>1.0</string></dict></plist>',
      )
      assert.equal(isMachOFile(binDest), true)
      assert.equal(isMachOFile(path.join(signBundle, 'Contents/Resources/app.asar')), false)
      signMacAppSafely(signBundle, path.join(repoRoot, 'build/entitlements.mac.plist'))
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', signBundle], { stdio: 'pipe' })
    }
    pass('R5-PKG-01: package-desktop.mjs invokes ad-hoc Mach-O signing on non-development mac builds without Developer ID')
  }

  // =========================================================================
  // 5. R5-PKG-03: package-server.mjs stages resources/news-briefing
  // =========================================================================
  {
    assert.ok(SERVER_REQUIRED_RESOURCES.includes('resources/preview-worker'))
    assert.ok(SERVER_OPTIONAL_RESOURCES.includes('resources/news-briefing'))
    const repoStagedList = resolveServerStagedResources(repoRoot)
    assert.ok(
      repoStagedList.includes('resources/news-briefing'),
      'resolveServerStagedResources(repoRoot) must include resources/news-briefing',
    )

    // Minimal fixture with resources/news-briefing present vs absent
    const srvRoot = path.join(temp, 'server-fixture')
    const srvStageWithNews = path.join(temp, 'server-stage-with-news')
    const srvStageNoNews = path.join(temp, 'server-stage-no-news')
    for (const rel of SERVER_REQUIRED_RESOURCES) {
      const full = path.join(srvRoot, rel)
      if (rel.includes('.') && !rel.startsWith('Modules/')) {
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, `fixture:${rel}`)
      } else {
        fs.mkdirSync(full, { recursive: true })
        fs.writeFileSync(path.join(full, 'marker.txt'), `dir:${rel}`)
      }
    }
    fs.mkdirSync(path.join(srvRoot, 'resources/news-briefing/__pycache__'), { recursive: true })
    fs.writeFileSync(path.join(srvRoot, 'resources/news-briefing/render.py'), '# render news briefing\n')
    fs.writeFileSync(path.join(srvRoot, 'resources/news-briefing/README.md'), '# News Briefing\n')
    fs.writeFileSync(path.join(srvRoot, 'resources/news-briefing/__pycache__/render.cpython-312.pyc'), 'pyc')

    const stagedWith = stageServerResources(srvRoot, srvStageWithNews)
    assert.ok(stagedWith.includes('resources/news-briefing'))
    assert.equal(fs.existsSync(path.join(srvStageWithNews, 'resources/news-briefing/render.py')), true)
    assert.equal(fs.existsSync(path.join(srvStageWithNews, 'resources/news-briefing/README.md')), true)
    assert.equal(
      fs.existsSync(path.join(srvStageWithNews, 'resources/news-briefing/__pycache__')),
      false,
      '__pycache__ must be excluded from staged resources/news-briefing',
    )

    fs.rmSync(path.join(srvRoot, 'resources/news-briefing'), { recursive: true, force: true })
    const stagedWithout = stageServerResources(srvRoot, srvStageNoNews)
    assert.equal(stagedWithout.includes('resources/news-briefing'), false)
    assert.equal(fs.existsSync(path.join(srvStageNoNews, 'resources/preview-worker/marker.txt')), true)
    pass('R5-PKG-03: package-server.mjs stages resources/news-briefing alongside resources/preview-worker')
  }

  console.log(`\nALL SEAT-11 PACKAGING & INSTALLER TESTS PASSED (${passed} checks)`)
} finally {
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
  fs.rmSync(temp, { recursive: true, force: true })
}
