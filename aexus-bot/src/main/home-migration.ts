import fs from 'node:fs'
import path from 'node:path'
import { homedir, hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { controlEndpoint } from '../../bin/platform.cjs'
import { atomicJson } from './atomic-file'
import { pickUiPreferences, UI_PREFERENCE_KEYS } from '../shared/preferences'

const REBASE_SCHEMA_VERSION = 3

export interface HomeMigrationResult {
  migrated: boolean
  reason: 'migrated' | 'custom-home' | 'target-exists' | 'no-legacy'
  from?: string
  to: string
  rebasedFiles?: string[]
  extractedUiPreferences?: boolean
}

const LEGACY_HOME_SEGMENTS = ['Agents', 'Company'] as const

function legacyHomeDirectory(userHome = homedir()): string {
  return path.join(userHome, LEGACY_HOME_SEGMENTS.join(''))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function assertLegacyDirectoryIdle(legacyDir: string): void {
  const lockFile = path.join(legacyDir, 'runtime.lock')
  if (fs.existsSync(lockFile)) {
    let lock: { pid?: number; host?: string } | undefined
    try {
      lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    } catch {
      throw new Error(`检测到损坏的旧数据目录锁文件 (${lockFile})，请先确认旧版 Aexus Bot 已退出后再重试迁移`)
    }
    if (lock?.host && lock.host !== hostname()) {
      throw new Error(`旧数据目录 (${legacyDir}) 正在被另一台主机 (${lock.host}) 占用，已取消自动迁移`)
    }
    if (typeof lock?.pid === 'number' && isProcessAlive(lock.pid)) {
      throw new Error(`检测到旧版 Aexus Bot (PID ${lock.pid}) 仍在使用 ${legacyDir}，请先完全退出旧版进程再重启以完成向 ~/.aexus-bot 的平滑迁移`)
    }
  }
  const socket = controlEndpoint(legacyDir)
  if (process.platform !== 'win32' && fs.existsSync(socket)) {
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        `const s=require('node:net').connect(process.argv[1]);s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(2),1000)`,
        socket,
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 2000, stdio: 'ignore', windowsHide: true },
    )
    if (probe.status !== 1) {
      throw new Error(`检测到旧服务仍在监听 ${socket}，请先停止旧版服务再重启以完成向 ~/.aexus-bot 的平滑迁移`)
    }
  }
  // Remove stale lock/socket left by an unclean previous shutdown before moving.
  fs.rmSync(lockFile, { force: true })
  if (process.platform !== 'win32') fs.rmSync(socket, { force: true })
}

function moveDirectoryAtomic(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try {
    fs.renameSync(from, to)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
  }
  const stage = `${to}.migrating-${randomUUID()}`
  try {
    fs.cpSync(from, stage, { recursive: true, verbatimSymlinks: true })
    fs.renameSync(stage, to)
    fs.rmSync(from, { recursive: true, force: true })
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

function rebaseStringValue(value: string, legacyPrefix: string, targetPrefix: string): string {
  if (value === legacyPrefix) return targetPrefix
  if (value.startsWith(legacyPrefix + '/')) return targetPrefix + value.slice(legacyPrefix.length)
  if (value.startsWith(legacyPrefix + '\\')) return targetPrefix + value.slice(legacyPrefix.length)
  return value
}

function rebaseJsonTree(node: unknown, legacyPrefix: string, targetPrefix: string): { value: unknown; changed: boolean } {
  if (typeof node === 'string') {
    const next = rebaseStringValue(node, legacyPrefix, targetPrefix)
    return { value: next, changed: next !== node }
  }
  if (Array.isArray(node)) {
    let changed = false
    const out = node.map((item) => {
      const res = rebaseJsonTree(item, legacyPrefix, targetPrefix)
      if (res.changed) changed = true
      return res.value
    })
    return { value: changed ? out : node, changed }
  }
  if (node && typeof node === 'object') {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'binding' && typeof v === 'string' && v.startsWith('[') && v.includes(legacyPrefix)) {
        try {
          const parsedBinding = JSON.parse(v)
          const rebasedBinding = rebaseJsonTree(parsedBinding, legacyPrefix, targetPrefix)
          if (rebasedBinding.changed) {
            changed = true
            out[k] = JSON.stringify(rebasedBinding.value)
            continue
          }
        } catch {}
      }
      const res = rebaseJsonTree(v, legacyPrefix, targetPrefix)
      if (res.changed) changed = true
      out[k] = res.value
    }
    return { value: changed ? out : node, changed }
  }
  return { value: node, changed: false }
}

function rebaseJsonFile(file: string, legacyPrefix: string, targetPrefix: string): boolean {
  if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink()) return false
  try {
    const raw = fs.readFileSync(file, 'utf8')
    if (!raw.includes(legacyPrefix)) return false
    const parsed = JSON.parse(raw)
    const { value, changed } = rebaseJsonTree(parsed, legacyPrefix, targetPrefix)
    if (!changed) return false
    atomicJson(file, value, false, true)
    return true
  } catch {
    return false
  }
}

function rebaseTextFilesInDir(dir: string, legacyPrefix: string, targetPrefix: string, rebased: string[], root: string): void {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      rebaseTextFilesInDir(full, legacyPrefix, targetPrefix, rebased, root)
      continue
    }
    if (!entry.isFile()) continue
    try {
      const st = fs.statSync(full)
      if (st.size > 1024 * 1024) continue
      const content = fs.readFileSync(full, 'utf8')
      if (!content.includes(legacyPrefix)) continue
      const updated = content
        .split(legacyPrefix + '/')
        .join(targetPrefix + '/')
        .split(legacyPrefix + '\\')
        .join(targetPrefix + '\\')
      if (updated !== content) {
        const tmp = `${full}.${randomUUID()}.tmp`
        fs.writeFileSync(tmp, updated, { encoding: 'utf8', mode: st.mode & 0o777 })
        fs.renameSync(tmp, full)
        rebased.push(path.relative(root, full))
      }
    } catch {
      /* Ignore unreadable binary or permission-restricted files */
    }
  }
}

function rebaseJsonFilesInDir(dir: string, legacyPrefix: string, targetPrefix: string, rebased: string[], root: string): void {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    if (!entry.name.endsWith('.json') && !entry.name.endsWith('.json.previous')) continue
    const full = path.join(dir, entry.name)
    if (rebaseJsonFile(full, legacyPrefix, targetPrefix)) {
      rebased.push(path.relative(root, full))
    }
  }
}

function rebaseChannelImportsSqlite(targetHome: string, legacyPrefix: string, targetPrefix: string, rebased: string[]): void {
  const dbPath = path.join(targetHome, 'channels', 'channels.sqlite')
  if (!fs.existsSync(dbPath) || fs.lstatSync(dbPath).isSymbolicLink()) return
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath)
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_file_imports'").get()
    if (!hasTable) return
    const slashPrefix = legacyPrefix + '/'
    const backslashPrefix = legacyPrefix + '\\'
    const rows = db
      .prepare('SELECT post_id, file_id, path FROM channel_file_imports WHERE path LIKE ? OR path LIKE ?')
      .all(slashPrefix + '%', backslashPrefix + '%') as Array<{ post_id: string; file_id: string; path: string }>
    if (!rows.length) return
    const update = db.prepare('UPDATE channel_file_imports SET path=? WHERE post_id=? AND file_id=?')
    for (const row of rows) {
      const next = rebaseStringValue(row.path, legacyPrefix, targetPrefix)
      if (next !== row.path) update.run(next, row.post_id, row.file_id)
    }
    rebased.push('channels/channels.sqlite')
  } catch {
    /* Ignore locked or uninitialized SQLite database; runtime fallback still resolves paths */
  } finally {
    try { db?.close() } catch {}
  }
}

function rebaseAllHomeStores(legacyHome: string, targetHome: string): string[] {
  const rebasedFiles: string[] = []
  const jsonTargets = [
    'sessions.json',
    'engineering.json',
    'engineering.json.previous',
    'engines/settings.json',
    'engines/settings.json.previous',
    'engine-resources.json',
    'engine-resources.json.previous',
    'cloud-hosts/hosts.json',
    'cloud-hosts/hosts.json.previous',
  ]
  for (const rel of jsonTargets) {
    if (rebaseJsonFile(path.join(targetHome, rel), legacyHome, targetHome)) {
      rebasedFiles.push(rel)
    }
  }
  rebaseJsonFilesInDir(path.join(targetHome, 'direct'), legacyHome, targetHome, rebasedFiles, targetHome)
  rebaseJsonFilesInDir(path.join(targetHome, 'chats'), legacyHome, targetHome, rebasedFiles, targetHome)
  rebaseTextFilesInDir(path.join(targetHome, 'cloud-hosts', 'ssh'), legacyHome, targetHome, rebasedFiles, targetHome)
  const cloudHostsDir = path.join(targetHome, 'cloud-hosts')
  if (fs.existsSync(cloudHostsDir)) {
    for (const entry of fs.readdirSync(cloudHostsDir, { withFileTypes: true })) {
      if (entry.isFile() && !entry.isSymbolicLink() && /^askpass-.*\.py$/.test(entry.name)) {
        const full = path.join(cloudHostsDir, entry.name)
        try {
          const st = fs.statSync(full)
          const content = fs.readFileSync(full, 'utf8')
          if (content.includes(legacyHome)) {
            const updated = content
              .split(legacyHome + '/')
              .join(targetHome + '/')
              .split(legacyHome + '\\')
              .join(targetHome + '\\')
            if (updated !== content) {
              const tmp = `${full}.${randomUUID()}.tmp`
              fs.writeFileSync(tmp, updated, { encoding: 'utf8', mode: st.mode & 0o777 })
              fs.renameSync(tmp, full)
              rebasedFiles.push(path.relative(targetHome, full))
            }
          }
        } catch {}
      }
    }
  }
  rebaseChannelImportsSqlite(targetHome, legacyHome, targetHome, rebasedFiles)
  return rebasedFiles
}

function repairExistingMigratedHome(legacyHome: string, targetHome: string): void {
  if (legacyHome === targetHome) return
  const markerPath = path.join(targetHome, 'migration.json')
  let existingMarker: Record<string, unknown> = {}
  if (fs.existsSync(markerPath) && !fs.lstatSync(markerPath).isSymbolicLink()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        if ((parsed as { rebaseSchemaVersion?: number }).rebaseSchemaVersion === REBASE_SCHEMA_VERSION) return
        existingMarker = parsed as Record<string, unknown>
      }
    } catch {}
  }
  const newlyRebased = rebaseAllHomeStores(legacyHome, targetHome)
  const priorRebased = Array.isArray(existingMarker.rebasedFiles) ? (existingMarker.rebasedFiles as string[]) : []
  try {
    atomicJson(
      markerPath,
      {
        version: 1,
        ...existingMarker,
        migratedAt: typeof existingMarker.migratedAt === 'number' ? existingMarker.migratedAt : Date.now(),
        targetHome,
        rebaseSchemaVersion: REBASE_SCHEMA_VERSION,
        rebasedFiles: [...new Set([...priorRebased, ...newlyRebased])],
      },
      false,
      true,
    )
  } catch {}
}

function extractLegacyUiPreferences(targetHome: string): boolean {
  const sessionsFile = path.join(targetHome, 'sessions.json')
  const uiPrefsFile = path.join(targetHome, 'ui-preferences.json')
  if (!fs.existsSync(sessionsFile) || fs.existsSync(uiPrefsFile)) return false
  try {
    const raw = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))
    if (!raw || typeof raw !== 'object' || !raw.preferences || typeof raw.preferences !== 'object') return false
    const hasAnyUi = UI_PREFERENCE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(raw.preferences, key))
    if (!hasAnyUi) return false
    atomicJson(
      uiPrefsFile,
      {
        version: 1,
        revision: 1,
        preferences: pickUiPreferences(raw.preferences),
      },
      false,
      true,
    )
    return true
  } catch {
    return false
  }
}

/**
 * Smoothly migrate the default configuration directory from the pre-rename legacy
 * directory into `~/.aexus-bot`. Never runs when `AEXUS_BOT_HOME` is explicitly set,
 * unless explicit `legacyHome`/`targetHome` paths are passed by tests.
 */
export function ensureHomeMigrated(options?: {
  env?: NodeJS.ProcessEnv
  userHome?: string
  legacyHome?: string
  targetHome?: string
}): HomeMigrationResult {
  const env = options?.env ?? process.env
  const userHome = options?.userHome ?? homedir()
  const explicitOverride = Boolean(options?.legacyHome || options?.targetHome)
  if (!explicitOverride && env.AEXUS_BOT_HOME) {
    return { migrated: false, reason: 'custom-home', to: path.resolve(env.AEXUS_BOT_HOME) }
  }
  const targetHome = path.resolve(options?.targetHome ?? path.join(userHome, '.aexus-bot'))
  const legacyHome = path.resolve(options?.legacyHome ?? legacyHomeDirectory(userHome))

  if (fs.existsSync(targetHome)) {
    extractLegacyUiPreferences(targetHome)
    repairExistingMigratedHome(legacyHome, targetHome)
    return { migrated: false, reason: 'target-exists', to: targetHome }
  }
  if (!fs.existsSync(legacyHome)) {
    return { migrated: false, reason: 'no-legacy', to: targetHome }
  }

  assertLegacyDirectoryIdle(legacyHome)
  moveDirectoryAtomic(legacyHome, targetHome)

  const rebasedFiles = rebaseAllHomeStores(legacyHome, targetHome)

  // Clear stale launcher wrappers so startup bootstrap regenerates them with ~/.aexus-bot paths.
  fs.rmSync(path.join(targetHome, 'cli', 'bin'), { recursive: true, force: true })
  const agentAccessDir = path.join(targetHome, 'agent-access')
  if (fs.existsSync(agentAccessDir)) {
    for (const entry of fs.readdirSync(agentAccessDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        fs.rmSync(path.join(agentAccessDir, entry.name, 'bin'), { recursive: true, force: true })
      }
    }
  }

  const extractedUiPreferences = extractLegacyUiPreferences(targetHome)
  atomicJson(
    path.join(targetHome, 'migration.json'),
    {
      version: 1,
      migratedAt: Date.now(),
      targetHome,
      rebaseSchemaVersion: REBASE_SCHEMA_VERSION,
      rebasedFiles,
      extractedUiPreferences,
    },
    false,
    true,
  )

  return {
    migrated: true,
    reason: 'migrated',
    from: legacyHome,
    to: targetHome,
    rebasedFiles,
    extractedUiPreferences,
  }
}
