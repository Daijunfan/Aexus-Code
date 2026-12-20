import { execFile } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const SKIP_DIR_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
  'CacheStorage',
  'ScriptCache',
  'Service Worker',
  'File System',
  'blob_storage',
  'OptimizationGuidePredictionModels',
  'Safe Browsing',
  'Crashpad',
])

const SINGLETON_FILES = [
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'DevToolsActivePort',
]

export type DiscoveredProfileInfo = {
  dirName: string
  name: string
  email: string
  gaiaId: string | null
}

export type DiscoverChromeProfileResult = {
  profileDir: string
  matchedEmail: string | null
  foundExactMatch?: boolean
  profiles: DiscoveredProfileInfo[]
  error?: string
}

/**
 * Parse Chrome's Local State JSON string to extract profile entries and resolve
 * targetEmail (case-insensitive) or auto-discover the primary signed-in profile.
 */
export function parseChromeLocalStateProfiles(
  raw: string,
  targetEmail = '',
): DiscoverChromeProfileResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      profileDir: 'Default',
      matchedEmail: null,
      profiles: [],
      error: `Invalid Local State JSON: ${(err as Error).message}`,
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      profileDir: 'Default',
      matchedEmail: null,
      profiles: [],
      error: 'Invalid Local State JSON: root value must be an object',
    }
  }

  const rootObj = parsed as Record<string, unknown>
  const profileSection =
    rootObj.profile && typeof rootObj.profile === 'object' && !Array.isArray(rootObj.profile)
      ? (rootObj.profile as Record<string, unknown>)
      : {}
  const infoCache =
    profileSection.info_cache &&
    typeof profileSection.info_cache === 'object' &&
    !Array.isArray(profileSection.info_cache)
      ? (profileSection.info_cache as Record<string, Record<string, unknown>>)
      : {}
  const normalizedTarget = (targetEmail || '').trim().toLowerCase()
  const profiles: DiscoveredProfileInfo[] = []
  let matchedDir: string | null = null
  let matchedEmail: string | null = null

  for (const [dirName, meta] of Object.entries(infoCache)) {
    const email = String(meta?.user_name || meta?.gaia_name || '').trim()
    profiles.push({
      dirName,
      name: String(meta?.name || dirName),
      email,
      gaiaId: meta?.gaia_id ? String(meta.gaia_id) : null,
    })
    if (normalizedTarget && email.toLowerCase() === normalizedTarget && !matchedDir) {
      matchedDir = dirName
      matchedEmail = email
    }
  }

  let selectedDir = matchedDir
  let selectedEmail = matchedEmail
  if (!normalizedTarget) {
    const defaultProfile = profiles.find((p) => p.dirName === 'Default' && p.email)
    const firstSignedIn = profiles.find((p) => p.email)
    const autoPicked = defaultProfile ?? firstSignedIn
    if (autoPicked) {
      selectedDir = autoPicked.dirName
      selectedEmail = autoPicked.email
    }
  }

  return {
    profileDir: selectedDir || 'Default',
    matchedEmail: selectedEmail,
    foundExactMatch: Boolean(matchedDir),
    profiles,
  }
}

/**
 * Synchronously inspect Chrome's Local State (read-only) to locate the profile directory
 * associated with targetEmail, or auto-discover the primary signed-in profile.
 */
export function discoverChromeProfileSync(
  chromeUserDataDir: string,
  targetEmail = '',
): DiscoverChromeProfileResult {
  if (!chromeUserDataDir || !chromeUserDataDir.trim()) {
    return {
      profileDir: 'Default',
      matchedEmail: null,
      profiles: [],
      error: 'Chrome user data directory is not configured',
    }
  }
  const localStatePath = path.join(chromeUserDataDir, 'Local State')
  let raw: string
  try {
    raw = fsSync.readFileSync(localStatePath, 'utf8')
  } catch (err) {
    return {
      profileDir: 'Default',
      matchedEmail: null,
      profiles: [],
      error: `Unable to read Local State: ${(err as Error).message}`,
    }
  }

  return parseChromeLocalStateProfiles(raw, targetEmail)
}

/**
 * Inspect Chrome's Local State (read-only) to locate the profile directory
 * associated with targetEmail, or auto-discover the primary signed-in profile.
 */
export async function discoverChromeProfile(
  chromeUserDataDir: string,
  targetEmail = '',
): Promise<DiscoverChromeProfileResult> {
  if (!chromeUserDataDir || !chromeUserDataDir.trim()) {
    return {
      profileDir: 'Default',
      matchedEmail: null,
      profiles: [],
      error: 'Chrome user data directory is not configured',
    }
  }
  const localStatePath = path.join(chromeUserDataDir, 'Local State')
  let raw: string
  try {
    raw = await fs.readFile(localStatePath, 'utf8')
  } catch (err) {
    return {
      profileDir: 'Default',
      matchedEmail: null,
      profiles: [],
      error: `Unable to read Local State: ${(err as Error).message}`,
    }
  }

  return parseChromeLocalStateProfiles(raw, targetEmail)
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p)
    return true
  } catch {
    return false
  }
}

/**
 * Copy a SQLite database safely without locking the live Chrome process.
 */
export async function copySqliteSafe(srcPath: string, dstPath: string): Promise<boolean> {
  if (!(await exists(srcPath))) return false
  await fs.mkdir(path.dirname(dstPath), { recursive: true })

  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await fs.rm(`${dstPath}${suffix}`, { force: true }).catch(() => {})
  }

  try {
    const escapedDst = dstPath.replace(/'/g, "''")
    await execFileAsync(
      'sqlite3',
      ['-readonly', srcPath, '.timeout 2000', `.backup '${escapedDst}'`],
      { timeout: 5000 },
    )
    return true
  } catch {
    await fs.copyFile(srcPath, dstPath)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (await exists(`${srcPath}${suffix}`)) {
        await fs.copyFile(`${srcPath}${suffix}`, `${dstPath}${suffix}`).catch(() => {})
      }
    }
    return true
  }
}

async function copyDirFiltered(srcDir: string, dstDir: string): Promise<void> {
  if (!(await exists(srcDir))) return
  await fs.mkdir(dstDir, { recursive: true })
  const entries = await fs.readdir(srcDir, { withFileTypes: true })

  await Promise.all(
    entries.map(async (entry) => {
      if (SKIP_DIR_NAMES.has(entry.name)) return
      if (entry.name.startsWith('Singleton')) return
      if (entry.name === 'LOCK') return

      const srcPath = path.join(srcDir, entry.name)
      const dstPath = path.join(dstDir, entry.name)

      try {
        if (entry.isDirectory()) {
          await copyDirFiltered(srcPath, dstPath)
        } else if (entry.isFile()) {
          await fs.copyFile(srcPath, dstPath)
        }
      } catch {
        // Ignore transient lock or vanished temp files in live Chrome profile
      }
    }),
  )
}

async function copyStorageDirFast(srcDir: string, dstDir: string): Promise<void> {
  if (!(await exists(srcDir))) return
  await fs.rm(dstDir, { recursive: true, force: true }).catch(() => {})
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('cp', ['-cR', srcDir, dstDir], { timeout: 8000 })
      await execFileAsync('find', [dstDir, '-name', 'LOCK', '-delete'], {
        timeout: 3000,
      }).catch(() => {})
      return
    } catch {
      await fs.rm(dstDir, { recursive: true, force: true }).catch(() => {})
    }
  }
  await copyDirFiltered(srcDir, dstDir)
}

export async function syncChromeProfile({
  chromeUserDataDir,
  relayProfileDir,
  accountEmail = '',
  profileDirOverride = null,
}: {
  chromeUserDataDir: string
  relayProfileDir: string
  accountEmail?: string
  profileDirOverride?: string | null
}): Promise<{
  profileDir: string
  matchedEmail: string | null
  foundExactMatch: boolean
  relayProfileDir: string
  durationMs: number
}> {
  const startedAt = Date.now()
  const discovery = await discoverChromeProfile(chromeUserDataDir, accountEmail)
  const profileDir = profileDirOverride || discovery.profileDir
  if (path.basename(profileDir) !== profileDir || profileDir === '.' || profileDir === '..') {
    throw new Error(`Invalid Chrome profile directory name: ${profileDir}`)
  }

  const srcProfilePath = path.join(chromeUserDataDir, profileDir)
  const dstProfilePath = path.join(relayProfileDir, profileDir)

  if (!(await exists(srcProfilePath))) {
    throw new Error(`Source Chrome profile directory not found: ${srcProfilePath}`)
  }

  await fs.mkdir(dstProfilePath, { recursive: true })

  await Promise.all(
    SINGLETON_FILES.map((name) =>
      fs.rm(path.join(relayProfileDir, name), { force: true }).catch(() => {}),
    ),
  )

  const srcLocalState = path.join(chromeUserDataDir, 'Local State')
  const dstLocalState = path.join(relayProfileDir, 'Local State')
  if (await exists(srcLocalState)) {
    await fs.copyFile(srcLocalState, dstLocalState)
  }

  const jsonFiles = ['Preferences', 'Secure Preferences']
  await Promise.all(
    jsonFiles.map(async (file) => {
      const src = path.join(srcProfilePath, file)
      const dst = path.join(dstProfilePath, file)
      if (await exists(src)) {
        await fs.copyFile(src, dst).catch(() => {})
      }
    }),
  )

  const dstCookies = path.join(dstProfilePath, 'Cookies')
  if (!(await exists(dstCookies))) {
    await copySqliteSafe(path.join(srcProfilePath, 'Cookies'), dstCookies)
  }
  const srcNetCookies = path.join(srcProfilePath, 'Network', 'Cookies')
  if (await exists(srcNetCookies)) {
    await copySqliteSafe(srcNetCookies, path.join(dstProfilePath, 'Network', 'Cookies'))
  }

  const storageDirs = ['Local Storage', 'Session Storage', 'IndexedDB']
  await Promise.all(
    storageDirs.map((dirName) =>
      copyStorageDirFast(
        path.join(srcProfilePath, dirName),
        path.join(dstProfilePath, dirName),
      ),
    ),
  )

  return {
    profileDir,
    matchedEmail: discovery.matchedEmail,
    foundExactMatch: Boolean(discovery.foundExactMatch),
    relayProfileDir,
    durationMs: Date.now() - startedAt,
  }
}
