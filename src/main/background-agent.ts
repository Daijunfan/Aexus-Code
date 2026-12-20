import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APP_HOME, DEFAULT_APP_HOME } from '../shared/core-paths'
import { isUsingIsolatedTestHome } from './bot-bridge/native-host'

export const BACKGROUND_LAUNCH_AGENT_LABEL = 'com.aexusbot.app.background'

export type BackgroundLaunchAgentOptions = {
  plistPath?: string
  executablePath?: string
  allowInTest?: boolean
  skipLaunchctl?: boolean
}

export type BackgroundLaunchAgentStatus = {
  supported: boolean
  eligible: boolean
  installed: boolean
  label: string
  plistPath: string
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function defaultBackgroundPlistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${BACKGROUND_LAUNCH_AGENT_LABEL}.plist`)
}

export function buildBackgroundLaunchAgentPlist(executablePath: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(BACKGROUND_LAUNCH_AGENT_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(executablePath)}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>AEXUS_BOT_BACKGROUND_START</key>',
    '    <string>1</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>ThrottleInterval</key>',
    '  <integer>15</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

function isEligibleProductionApp(executablePath: string, allowInTest?: boolean): boolean {
  if (allowInTest) return true
  if (process.platform !== 'darwin') return false
  if (process.env.AEXUS_BOT_HEADLESS === '1' || process.env.AEXUS_BOT_HIDDEN === '1' || process.env.AEXUS_BOT_OFFSCREEN === '1') {
    return false
  }
  if (isUsingIsolatedTestAppHome()) return false
  // Only register LaunchAgent for an actually installed macOS Application bundle (never dev/release copies).
  return executablePath.startsWith('/Applications/') && executablePath.includes('.app/Contents/MacOS/')
}

function bootoutLaunchAgent(plistPath: string, skipLaunchctl?: boolean): void {
  if (skipLaunchctl || process.platform !== 'darwin') return
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid === null) return
  try {
    execFileSync('/bin/launchctl', ['bootout', `gui/${uid}/${BACKGROUND_LAUNCH_AGENT_LABEL}`], {
      stdio: 'ignore',
      timeout: 5000,
    })
  } catch {
    try {
      execFileSync('/bin/launchctl', ['bootout', `gui/${uid}`, plistPath], {
        stdio: 'ignore',
        timeout: 5000,
      })
    } catch {
      // Already unloaded or not loaded in this session.
    }
  }
}

export function backgroundLaunchAgentStatus(opts: BackgroundLaunchAgentOptions = {}): BackgroundLaunchAgentStatus {
  const plistPath = opts.plistPath ?? defaultBackgroundPlistPath()
  const executablePath = opts.executablePath ?? process.execPath
  const supported = process.platform === 'darwin' || Boolean(opts.allowInTest)
  const eligible = isEligibleProductionApp(executablePath, opts.allowInTest)
  return {
    supported,
    eligible,
    installed: existsSync(plistPath),
    label: BACKGROUND_LAUNCH_AGENT_LABEL,
    plistPath,
  }
}

/**
 * Sync the macOS LaunchAgent that guarantees Aexus Bot resumes silently in the background
 * after a Mac reboot/login or unexpected process exit whenever `keepBackgroundTasksRunning` is enabled.
 * Clean exits (`exit(0)` via "Quit Completely" or installer) do NOT respawn thanks to `SuccessfulExit: false`.
 */
export function syncBackgroundLaunchAgent(
  enabled: boolean,
  opts: BackgroundLaunchAgentOptions = {},
): BackgroundLaunchAgentStatus {
  const plistPath = opts.plistPath ?? defaultBackgroundPlistPath()
  const executablePath = opts.executablePath ?? process.execPath
  const supported = process.platform === 'darwin' || Boolean(opts.allowInTest)
  const eligible = isEligibleProductionApp(executablePath, opts.allowInTest)

  if (!supported || !eligible) {
    return {
      supported,
      eligible,
      installed: existsSync(plistPath),
      label: BACKGROUND_LAUNCH_AGENT_LABEL,
      plistPath,
    }
  }

  try {
    if (enabled) {
      const content = buildBackgroundLaunchAgentPlist(executablePath)
      const current = existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : ''
      if (current !== content) {
        mkdirSync(path.dirname(plistPath), { recursive: true, mode: 0o755 })
        const tempPath = `${plistPath}.${process.pid}.${Date.now()}.tmp`
        writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
        renameSync(tempPath, plistPath)
      }
    } else if (existsSync(plistPath)) {
      bootoutLaunchAgent(plistPath, opts.skipLaunchctl)
      rmSync(plistPath, { force: true })
    }
  } catch (error) {
    console.error('[Background LaunchAgent]', error instanceof Error ? error.message : String(error))
  }

  return {
    supported,
    eligible,
    installed: existsSync(plistPath),
    label: BACKGROUND_LAUNCH_AGENT_LABEL,
    plistPath,
  }
}

export function isUsingIsolatedTestAppHome(): boolean {
  return path.resolve(APP_HOME) !== path.resolve(DEFAULT_APP_HOME) || isUsingIsolatedTestHome()
}
