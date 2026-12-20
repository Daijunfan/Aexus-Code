import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APP_HOME } from '../../shared/core-paths'
import { applicationRoot } from '../resources'
import type { ChatsConfig } from './types'

export const CHATS_VERSION = '1.0.0'
export const DEFAULT_EXT_PORT = 19528
export const DEFAULT_EXT_HOST = '127.0.0.1'

export function resolveExtensionDir(overrideDir?: string): string {
  const envDir = overrideDir ?? process.env.AEXUS_BOT_CHATS_EXTENSION_DIR
  if (envDir && envDir.trim()) {
    return path.resolve(envDir.trim())
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    const packagedDir = path.join(resourcesPath, 'chrome-extension')
    if (fs.existsSync(packagedDir)) return packagedDir
  }
  return path.join(applicationRoot(), 'resources', 'chrome-extension')
}

export function resolveChromeExecutable(overridePath?: string): string {
  const explicit = overridePath ?? process.env.AEXUS_BOT_CHATS_CHROME_PATH
  if (explicit && explicit.trim()) return explicit.trim()

  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    const candidates = [
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]
    return candidates.find((p) => fs.existsSync(p)) ?? candidates[0]
  }
  const linuxCandidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  return linuxCandidates.find((p) => fs.existsSync(p)) ?? linuxCandidates[0]
}

export function resolveChromeUserDataDir(overrideDir?: string): string {
  const explicit = overrideDir ?? process.env.AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR
  if (explicit && explicit.trim()) return explicit.trim()

  const homeDir = os.homedir()
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome')
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
    return path.join(localAppData, 'Google', 'Chrome', 'User Data')
  }
  return path.join(homeDir, '.config', 'google-chrome')
}

function parsePort(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n
  return fallback
}

export function getChatsConfig(overrides: Partial<ChatsConfig> = {}): ChatsConfig {
  const appHome = process.env.AEXUS_BOT_HOME || APP_HOME
  const chatsRootDir = overrides.chatsRootDir ?? path.join(appHome, 'chats-web')
  const port = parsePort(
    overrides.port ?? process.env.AEXUS_BOT_CHATS_EXT_PORT,
    DEFAULT_EXT_PORT,
  )

  return {
    host: overrides.host ?? process.env.AEXUS_BOT_CHATS_EXT_HOST ?? DEFAULT_EXT_HOST,
    port,
    accountEmail: overrides.accountEmail ?? process.env.AEXUS_BOT_CHATS_CHROME_EMAIL ?? '',
    chromeProfile:
      overrides.chromeProfile !== undefined
        ? overrides.chromeProfile
        : (process.env.AEXUS_BOT_CHATS_CHROME_PROFILE || null),
    chromeExecutable: resolveChromeExecutable(overrides.chromeExecutable),
    chromeUserDataDir: resolveChromeUserDataDir(overrides.chromeUserDataDir),
    chatsRootDir,
    attachmentsDir: overrides.attachmentsDir ?? path.join(chatsRootDir, 'attachments'),
    relayProfileDir: overrides.relayProfileDir ?? path.join(chatsRootDir, 'chrome-relay-profile'),
    pidFilePath: overrides.pidFilePath ?? path.join(chatsRootDir, 'headless.pid'),
    extensionDir: resolveExtensionDir(overrides.extensionDir),
    disableLiveDevtools:
      overrides.disableLiveDevtools ?? process.env.AEXUS_BOT_CHATS_DISABLE_LIVE_DEVTOOLS === '1',
    fixtureMode: overrides.fixtureMode ?? process.env.AEXUS_BOT_CHATS_FIXTURE === '1',
    version: overrides.version ?? CHATS_VERSION,
  }
}
