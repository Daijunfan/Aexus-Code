#!/usr/bin/env node
// Never replace an ASAR at a path still used by an Electron process: archive offsets are cached.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')
const bundleId = 'com.aexusbot.app'
const acceptedLegacyBundleIds = new Set(['com.' + 'agents' + 'company.app'])
const isOwnBundle = (id) => id === bundleId || acceptedLegacyBundleIds.has(id)
const LSREGISTER_BIN =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
const INSTALL_USAGE =
  'Usage: npm run install:mac -- --source "/path/Aexus Bot.app" [--target "/path/Aexus Bot.app"] [--force]'

const plist = (app, key) =>
  execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, path.join(app, 'Contents/Info.plist')], {
    encoding: 'utf8',
  }).trim()

function bundleContentMarkers(target) {
  const markers = new Set()
  if (typeof target === 'string' && target.trim()) {
    const trimmed = target.trim().replace(/\/+$/, '')
    if (trimmed) markers.add(trimmed + '/Contents/')
    const resolved = path.resolve(trimmed)
    markers.add(resolved + '/Contents/')
    try {
      markers.add(fs.realpathSync(resolved) + '/Contents/')
    } catch {}
  }
  return [...markers]
}

function commandUsesBundle(cmd, markers) {
  return markers.some((marker) => {
    let idx = cmd.indexOf(marker)
    while (idx !== -1) {
      if (idx === 0 || /[\s"'=]/.test(cmd[idx - 1])) return true
      idx = cmd.indexOf(marker, idx + 1)
    }
    return false
  })
}

export function runningAppPids(target, psOutput) {
  const markers = bundleContentMarkers(target)
  if (!markers.length) return []
  const out = psOutput ?? execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  return out
    .split('\n')
    .map((line) => {
      const match = line.trim().match(/^(\d+)\s+(.*)$/)
      if (!match) return null
      const [, pid, cmd] = match
      return commandUsesBundle(cmd, markers) ? Number(pid) : null
    })
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
}

export function runningApp(target, psOutput) {
  const markers = bundleContentMarkers(target)
  if (!markers.length) return []
  const out = psOutput ?? execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  return out
    .split('\n')
    .map((line) => {
      const match = line.trim().match(/^(\d+)\s+(.*)$/)
      if (!match) return null
      const [, pid, cmd] = match
      if (Number(pid) === process.pid) return null
      return commandUsesBundle(cmd, markers) ? cmd : null
    })
    .filter(Boolean)
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function stopRunningApps(apps, graceMs = 2500) {
  if (process.platform === 'darwin' && typeof process.getuid === 'function') {
    try {
      execFileSync('/bin/launchctl', ['bootout', `gui/${process.getuid()}/com.aexusbot.app.background`], {
        stdio: 'ignore',
        timeout: 4000,
      })
    } catch {}
  }
  const unique = [...new Set(apps)]
  const pids = [...new Set(unique.flatMap((app) => runningAppPids(app)))]
  if (!pids.length) return []
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!unique.some((app) => runningAppPids(app).length)) return pids
    sleepSync(100)
  }
  const stubborn = [...new Set(unique.flatMap((app) => runningAppPids(app)))]
  for (const pid of stubborn) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
  const hardDeadline = Date.now() + 2000
  while (Date.now() < hardDeadline && unique.some((app) => runningAppPids(app).length)) sleepSync(80)
  return pids
}

export function parseInstallCliArgs(args) {
  let source
  let target
  let force = false
  let sawSource = false
  let sawTarget = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--force') {
      force = true
      continue
    }
    if (arg === '--source' || arg.startsWith('--source=')) {
      sawSource = true
      const val = arg === '--source' ? args[++i] : arg.slice('--source='.length)
      if (typeof val !== 'string' || val.trim() === '' || (arg === '--source' && val.startsWith('--'))) {
        throw new Error(`Missing value for --source. ${INSTALL_USAGE}`)
      }
      source = val
      continue
    }
    if (arg === '--target' || arg.startsWith('--target=')) {
      sawTarget = true
      const val = arg === '--target' ? args[++i] : arg.slice('--target='.length)
      if (typeof val !== 'string' || val.trim() === '' || (arg === '--target' && val.startsWith('--'))) {
        throw new Error(`Missing value for --target. ${INSTALL_USAGE}`)
      }
      target = val
      continue
    }
    throw new Error(`Unknown option: ${arg}. ${INSTALL_USAGE}`)
  }

  if (!sawSource || !source) {
    throw new Error(INSTALL_USAGE)
  }
  if (sawTarget && !target) {
    throw new Error(`Missing value for --target. ${INSTALL_USAGE}`)
  }

  return { source, target, force }
}

export function installApp({
  source,
  target = '/Applications/Aexus Bot.app',
  home = process.env.AEXUS_BOT_HOME ||
    (fs.existsSync(path.join(os.homedir(), 'AgentsCompany'))
      ? path.join(os.homedir(), 'AgentsCompany')
      : path.join(os.homedir(), '.aexus-bot')),
  force = false,
  lsregister,
} = {}) {
  if (typeof source !== 'string' || !source.trim()) {
    throw new Error(`Missing value for --source. ${INSTALL_USAGE}`)
  }
  if (typeof target !== 'string' || !target.trim()) {
    throw new Error(`Missing value for --target. ${INSTALL_USAGE}`)
  }
  source = path.resolve(source)
  target = path.resolve(target)
  const sourceReal = fs.realpathSync(source)
  const targetParentReal = fs.existsSync(path.dirname(target)) ? fs.realpathSync(path.dirname(target)) : path.dirname(target)
  const targetReal = fs.existsSync(target) ? fs.realpathSync(target) : path.join(targetParentReal, path.basename(target))
  if (
    sourceReal === targetReal ||
    sourceReal.startsWith(targetReal + path.sep) ||
    targetReal.startsWith(sourceReal + path.sep)
  ) {
    throw new Error('Source and target must differ and cannot contain one another')
  }
  const backups = path.join(home, 'backups')
  const historical = fs.existsSync(backups)
    ? fs
        .readdirSync(backups, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /\.(app|backup)$/.test(entry.name))
        .map((entry) => path.join(backups, entry.name))
        .filter((app) => fs.existsSync(path.join(app, 'Contents/Info.plist')) && isOwnBundle(plist(app, 'CFBundleIdentifier')))
    : []
  const legacyNames =
    path.basename(target) === 'Aexus Bot.app'
      ? ['Avalon.app', 'Anexus.app', 'Agents' + ' Company.app', 'Aexus.app']
      : path.basename(target) === 'Avalon.app'
        ? ['Anexus.app', 'Agents' + ' Company.app']
        : path.basename(target) === 'Anexus.app'
          ? ['Agents' + ' Company.app']
          : []
  const legacies = legacyNames.map((name) => path.join(path.dirname(target), name))
  const replaced = [
    target,
    ...legacies.filter((app) => {
      if (app === source || app === sourceReal) return false
      if (!fs.existsSync(app)) return false
      try {
        return fs.realpathSync(app) !== sourceReal
      } catch {
        return true
      }
    }),
  ].filter((app) => fs.existsSync(app))
  const allBundles = [...new Set([source, sourceReal, target, targetReal, ...replaced, ...historical])]
  const stopped = () => {
    if (allBundles.some((app) => runningApp(app).length)) {
      throw new Error(
        'Close Aexus Bot and legacy application versions before installing. Running applications cannot be replaced; no app files were changed.',
      )
    }
  }
  if (force) stopRunningApps(allBundles)
  stopped()
  if (plist(sourceReal, 'CFBundleIdentifier') !== bundleId || replaced.some((app) => !isOwnBundle(plist(app, 'CFBundleIdentifier')))) {
    throw new Error('Unexpected application identity')
  }
  const archive = path.join(sourceReal, 'Contents/Resources/app.asar')
  const html = asar.extractFile(archive, 'out/renderer/index.html').toString('utf8')
  if (!html.startsWith('<!doctype html>') || !html.includes('id="root"')) throw new Error('Invalid renderer HTML')
  for (const [, file] of html.matchAll(/(?:src|href)="\.\/([^"?#]+)"/g)) {
    if (!asar.extractFile(archive, 'out/renderer/' + file).length) throw new Error('Empty renderer asset: ' + file)
  }
  const version = plist(sourceReal, 'CFBundleShortVersionString')
  const stamp = Date.now().toString()
  const work = fs.mkdtempSync(path.join(path.dirname(target), '.Aexus-Bot-install-'))
  const stage = path.join(work, 'next')
  const moved = []
  const isApplicationsTarget = path.dirname(target) === '/Applications' || path.dirname(targetReal) === '/Applications'
  const runLsregister =
    typeof lsregister === 'function'
      ? lsregister
      : isApplicationsTarget
        ? (lsArgs, ignoreErrors = false) =>
            execFileSync(LSREGISTER_BIN, lsArgs, ignoreErrors ? { stdio: 'ignore' } : undefined)
        : null
  const unregisterBundle = (bundlePath) => {
    if (!runLsregister) return
    try {
      runLsregister(['-u', bundlePath], true)
    } catch {}
  }

  fs.mkdirSync(backups, { recursive: true })
  try {
    execFileSync('/usr/bin/ditto', [sourceReal, stage])
    if (!fs.readFileSync(path.join(stage, 'Contents/Resources/app.asar')).equals(fs.readFileSync(archive))) {
      throw new Error('Staged archive verification failed')
    }
    if (force) stopRunningApps(allBundles)
    stopped()
    const data = path.join(home, 'sessions.json')
    if (fs.existsSync(data)) fs.copyFileSync(data, path.join(backups, 'before-' + version + '-' + stamp + '.json'))
    const schedules = path.join(home, 'schedules.json')
    if (fs.existsSync(schedules)) {
      fs.copyFileSync(schedules, path.join(backups, 'schedules-before-' + version + '-' + stamp + '.json'))
    }
    let installed = false
    try {
      // Old bundles exist only during this transaction, for failed-install rollback.
      for (const app of replaced) {
        const backup = path.join(work, path.basename(app))
        fs.renameSync(app, backup)
        moved.push({ app, backup })
      }
      fs.renameSync(stage, target)
      installed = true
      if (runLsregister) runLsregister(['-f', target], false)
    } catch (error) {
      if (installed) fs.rmSync(target, { recursive: true, force: true })
      for (const { app, backup } of moved.reverse()) fs.renameSync(backup, app)
      throw error
    }
    for (const { app, backup } of moved) {
      if (app !== target && app !== targetReal) unregisterBundle(app)
      unregisterBundle(backup)
      fs.rmSync(backup, { recursive: true, force: true })
    }
    // A successful install consumes its candidate too; retaining it registers a second App.
    for (const app of new Set([source, sourceReal, ...historical])) {
      if (app === target || app === targetReal) continue
      unregisterBundle(app)
      fs.rmSync(app, { recursive: true, force: true })
    }
    if (runLsregister) {
      try {
        runLsregister(['-f', target], true)
      } catch {}
    }
    // Clean up all leftover build/compile/release outputs on real /Applications installs
    // so no stale compiled bundles, out/ artifacts, or extra .app copies remain on disk.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const releaseDir = path.join(repoRoot, 'release')
    const releaseDirReal = fs.existsSync(releaseDir) ? fs.realpathSync(releaseDir) : releaseDir
    if (
      isApplicationsTarget &&
      (source.startsWith(releaseDir + path.sep) || sourceReal.startsWith(releaseDirReal + path.sep))
    ) {
      for (const tempDir of [
        releaseDir,
        path.join(repoRoot, 'out'),
        path.join(repoRoot, 'dist'),
        path.join(repoRoot, 'build', 'cli'),
        path.join(repoRoot, 'build', 'plugins'),
        path.join(repoRoot, 'artifacts', 'cache'),
      ]) {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    }
    return { version, target, backup: null, legacyBackup: null }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
    if (!moved.some(({ backup }) => fs.existsSync(backup))) fs.rmSync(work, { recursive: true, force: true })
  }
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
  try {
    const parsed = parseInstallCliArgs(process.argv.slice(2))
    console.log(
      JSON.stringify(
        installApp({
          source: parsed.source,
          target: parsed.target,
          force: parsed.force,
        }),
        null,
        2,
      ),
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
