import { applicationRoot } from './resources'
import {storageFolderName} from '../shared/storage-folder'
import {
  allocateUniqueSlugSync,
  employeeFolderSlug,
  normalizeFolderSlug,
  RESERVED_WORKSPACE_CONTAINERS,
} from '../shared/directory-names'
import type { MigrationEntityKind } from '../shared/storage-migration'
import {remoteTarget, type RemoteTarget} from '../shared/remote'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { posix, win32, basename, dirname, isAbsolute, parse, relative, resolve, sep, join } from 'node:path'
import {homedir} from 'node:os'
import { APP_HOME } from '../shared/protocol'
import { isTrustedPluginSource, requirePlugin } from './plugins/registry'
import { cloudHostTarget, expandHomePath, listCloudHosts } from './cloud-hosts'
import { all as channelRowsAll, directory as channelStoreDirectory } from './channel-store'
import { catalogReadOnly as chatGroupsReadOnly } from './chat-group-store'
import type { EmployeeKind, Engine, Store, StoredSession, TeamSettings } from '../shared/types'
import { employeeSettings } from '../shared/types'
export { employeeDirectoryName as workspaceName } from '../shared/office'

export function entityBucketSubdir(entityKind: MigrationEntityKind): string | undefined {
  if (entityKind === 'group') return 'groups'
  if (entityKind === 'bot-channel') return 'bot-channels'
  if (entityKind === 'channel') return 'channels'
  return undefined
}

export function defaultLocalEntityRoot(
  store: Pick<Store, 'preferences'> | undefined,
  entityKind: MigrationEntityKind,
): string {
  const base = centralizedWorkspacesRoot(store)
  const sub = entityBucketSubdir(entityKind)
  return sub ? resolve(base, sub) : base
}

export function centralizedWorkspacesRoot(store?: Pick<Store, 'preferences'>): string {
  const configured = store?.preferences?.employeeWorkspacesRoot?.trim()
  return resolve(configured || process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES || process.env.AEXUS_BOT_PROJECTS || join(homedir(), 'Aexus-bot-workspaces'))
}

/** Portable data storage, or a legacy development source marker; never packaged App resources. */
export function pluginWorkspaceBase(id: string): string {
  const plugin = requirePlugin(id)
  if (!process.env.AEXUS_BOT_WORKSPACES && isTrustedPluginSource(plugin)) {
    const marker = join(plugin.directory, 'source-location.json')
    if (existsSync(marker)) {
      try {
        const parsed = JSON.parse(readFileSync(marker, 'utf8')) as { source?: unknown }
        if (typeof parsed?.source === 'string' && existsSync(parsed.source)) {
          return join(realpathSync(parsed.source), 'workspaces')
        }
      } catch {
        /* ignore malformed development marker */
      }
    }
  }
  const appHome = process.env.AEXUS_BOT_HOME ? resolve(process.env.AEXUS_BOT_HOME) : APP_HOME
  return resolve(
    process.env.AEXUS_BOT_WORKSPACES || join(appHome, 'workspaces'),
    plugin.workspaceDirectory || `${plugin.id}-workspace`,
  )
}

/** Collection views are an explicit plugin capability, not an ID-specific host branch. */
export function defaultPluginWorkspace(id:string):string {
  const base=pluginWorkspaceBase(id)
  return requirePlugin(id).defaultWorkspace==='collection'?base:join(base,'default')
}

/** Previous direct-plugin workspace, retained so the first open can import its files. */
export function legacyPluginWorkspace(id:string):string {
  const plugin=requirePlugin(id)
  return join(process.env.AEXUS_BOT_WORKSPACES||join(homedir(),'develop','Aexus-bot-workspace'),plugin.workspaceDirectory||`${plugin.id}-workspace`)
}

import { canonicalizePath, isInside } from './fs/path-guard'
export function inside(root: string, candidate: string): boolean {
  return isInside(root, candidate, { realpath: true })
}

export const SENSITIVE_HOME_REL_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.codex',
  '.claude',
  '.cline',
  '.dsh',
  '.gemini',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.inputrc',
  '.gitconfig',
  '.git-credentials',
  '.vscode',
  '.cursor',
  join('.config', 'gh'),
  join('.config', 'gcloud'),
  join('.config', 'autostart'),
  join('Library', 'Keychains'),
  join('Library', 'Cookies'),
  join('Library', 'Safari'),
  join('Library', 'LaunchAgents'),
  join('Library', 'LaunchDaemons'),
  join('Library', 'Preferences'),
  join('Library', 'Application Support'),
  join('Library', 'Application Support', 'Google', 'Chrome'),
  join('Library', 'Application Support', 'Chromium'),
  join('Library', 'Application Support', 'Firefox'),
] as const

export function currentAppHome(): string {
  return process.env.AEXUS_BOT_HOME ? resolve(process.env.AEXUS_BOT_HOME) : resolve(APP_HOME)
}

export function isSensitiveOrDotfileHomePath(
  targetPath: string,
  rawInputPath: string = targetPath,
  userHome: string = homedir(),
): boolean {
  for (const rel of SENSITIVE_HOME_REL_PATHS) {
    const sensitiveTarget = join(userHome, rel)
    if (
      isInside(sensitiveTarget, targetPath, { realpath: true, allowEqual: true }) ||
      (rawInputPath !== targetPath && isInside(sensitiveTarget, rawInputPath, { realpath: true, allowEqual: true }))
    ) {
      return true
    }
  }
  const canonicalHome = canonicalizePath(userHome)
  const canonicalTarget = canonicalizePath(targetPath)
  const absRaw = resolve(rawInputPath)
  if (
    (dirname(canonicalTarget) === canonicalHome && basename(canonicalTarget).startsWith('.')) ||
    (canonicalizePath(dirname(absRaw)) === canonicalHome && basename(absRaw).startsWith('.'))
  ) {
    return true
  }
  return false
}

export function isVerifiedPluginWorkspacePath(pluginId: string | undefined, targetPath: string): boolean {
  if (!pluginId || typeof pluginId !== 'string' || !targetPath || typeof targetPath !== 'string') return false
  let base: string
  let def: string
  try {
    requirePlugin(pluginId)
    base = pluginWorkspaceBase(pluginId)
    def = defaultPluginWorkspace(pluginId)
  } catch {
    return false
  }
  const appHome = currentAppHome()
  if (isInside(appHome, base, { realpath: true, allowEqual: true })) {
    if (!isInside(join(appHome, 'workspaces'), base, { realpath: true, allowEqual: false })) {
      return false
    }
  }
  if (isInside(applicationRoot(), targetPath, { realpath: true, allowEqual: true })) return false
  if (isSensitiveOrDotfileHomePath(targetPath, targetPath)) return false
  return (
    isInside(base, targetPath, { realpath: true, allowEqual: true }) ||
    isInside(def, targetPath, { realpath: true, allowEqual: true })
  )
}

export function assertSafeStorageDirectoryPath(
  targetPath: string,
  options: {
    label?: string
    rawInputPath?: string
    allowHomeRoot?: boolean
    allowAppHomeWorkspaces?: boolean
    verifiedPluginId?: string
  } = {},
): void {
  const label = options.label ?? 'Workspace'
  const rawInput = options.rawInputPath ?? targetPath
  if (typeof targetPath !== 'string' || !targetPath || /[\0\r\n]/.test(targetPath) || !isAbsolute(targetPath)) {
    throw new Error(`Forbidden: ${label} requires an absolute path without control characters`)
  }
  const abs = resolve(targetPath)
  const canonical = canonicalizePath(abs)
  if (abs === parse(abs).root || canonical === parse(canonical).root) {
    throw new Error(`Forbidden: ${label} cannot use the filesystem root`)
  }
  if (isInside(applicationRoot(), abs, { realpath: true, allowEqual: true })) {
    throw new Error(`Forbidden: ${label} cannot target application installation root`)
  }
  const appHomes = new Set([currentAppHome(), resolve(APP_HOME)])
  for (const appHome of appHomes) {
    if (isInside(appHome, abs, { realpath: true, allowEqual: true })) {
      const allowedInWorkspaces =
        options.allowAppHomeWorkspaces === true &&
        isInside(join(appHome, 'workspaces'), abs, { realpath: true, allowEqual: false })
      const allowedVerifiedPlugin =
        Boolean(options.verifiedPluginId) && isVerifiedPluginWorkspacePath(options.verifiedPluginId, abs)
      if (!allowedInWorkspaces && !allowedVerifiedPlugin) {
        throw new Error(`Forbidden: ${label} cannot target protected APP_HOME state directory`)
      }
    }
  }
  const userHome = homedir()
  const canonicalHome = canonicalizePath(userHome)
  if (!options.allowHomeRoot && canonical === canonicalHome) {
    throw new Error(`Forbidden: ${label} cannot target the user home directory root`)
  }
  if (isSensitiveOrDotfileHomePath(canonical, rawInput, userHome)) {
    throw new Error(`Forbidden: ${label} cannot target protected OS credential or home dotfile paths`)
  }
}

export function normalizeRemotePath(os: RemoteTarget['os'], rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (os === 'windows') {
    const unified = trimmed.replace(/\//g, '\\')
    const norm = win32.normalize(unified)
    const root = win32.parse(norm).root
    const cleaned = root && norm === root ? norm : norm.replace(/\\+$/, '')
    return cleaned.toLowerCase()
  }
  const norm = posix.normalize(trimmed)
  return norm === '/' ? '/' : norm.replace(/\/+$/, '')
}

export function sameRemotePath(
  os: RemoteTarget['os'],
  a?: string | null,
  b?: string | null,
): boolean {
  if (!a?.trim() || !b?.trim()) return false
  return normalizeRemotePath(os, a) === normalizeRemotePath(os, b)
}

export function isRemotePathInside(
  os: RemoteTarget['os'],
  root: string,
  candidate?: string | null,
  options: { allowEqual?: boolean } = {},
): boolean {
  if (!root?.trim() || !candidate?.trim()) return false
  const allowEqual = options.allowEqual ?? true
  if (os === 'windows') {
    const rootUnified = root.trim().replace(/\//g, '\\')
    const candUnified = candidate.trim().replace(/\//g, '\\')
    if (!(/^[a-z]:\\/i.test(rootUnified) || rootUnified.startsWith('\\\\'))) return false
    if (!(/^[a-z]:\\/i.test(candUnified) || candUnified.startsWith('\\\\'))) return false
    const normRoot = normalizeRemotePath(os, rootUnified)
    const normCand = normalizeRemotePath(os, candUnified)
    if (normRoot === normCand) return allowEqual
    const rel = win32.relative(normRoot, normCand)
    if (!rel) return allowEqual
    return rel !== '..' && !rel.startsWith(`..${win32.sep}`) && !win32.isAbsolute(rel) && !/^[a-z]:/i.test(rel)
  }
  if (!root.trim().startsWith('/') || !candidate.trim().startsWith('/')) return false
  const normRoot = normalizeRemotePath(os, root)
  const normCand = normalizeRemotePath(os, candidate)
  if (normRoot === normCand) return allowEqual
  const rel = posix.relative(normRoot, normCand)
  if (!rel) return allowEqual
  return rel !== '..' && !rel.startsWith(`..${posix.sep}`) && !posix.isAbsolute(rel)
}

export function employeeRoot(store:Readonly<Store>,card:Partial<StoredSession>){
  const config=employeeSettings(store,card)
  if(config.mode==='cloud')return card.remoteRoot??config.remote?.directory??(card.cwd?posix.dirname(card.cwd):undefined)
  if(config.mode==='work')return card.pluginId?defaultPluginWorkspace(card.pluginId):card.cwd?dirname(card.cwd):undefined
  return centralizedWorkspacesRoot(store)
}

const WORKSPACE_PATH_CACHE_TTL_MS = 1500
const WORKSPACE_STATUSES_TTL_MS = 1000
const dirProbeCache = new Map<string, { at: number; realpath: string }>()
let workspacePathEpoch = 0
const workspaceStatusesCache = new WeakMap<object, { at: number; epoch: number; root: string; result: StoredSession[] }>()

export function invalidateWorkspacePathCache(target?: string): void {
  workspacePathEpoch++
  if (!target) {
    dirProbeCache.clear()
    return
  }
  const resolvedTarget = resolve(target)
  const targets = new Set<string>([resolvedTarget])
  try {
    let ancestor = resolvedTarget
    while (!existsSync(ancestor)) {
      const next = dirname(ancestor)
      if (next === ancestor) break
      ancestor = next
    }
    if (existsSync(ancestor)) {
      const realAncestor = realpathSync(ancestor)
      const canonicalTarget = ancestor === resolvedTarget ? realAncestor : resolve(realAncestor, relative(ancestor, resolvedTarget))
      targets.add(canonicalTarget)
    }
  } catch {
    /* Best-effort canonical resolution when target or ancestor was concurrently removed. */
  }
  const parents = new Set<string>()
  for (const t of targets) {
    parents.add(dirname(t))
  }
  const matchesTargetOrChild = (candidate: string): boolean => {
    if (parents.has(candidate)) return true
    for (const t of targets) {
      const prefix = t.endsWith(sep) ? t : t + sep
      if (candidate === t || candidate.startsWith(prefix)) return true
    }
    return false
  }
  for (const [key, entry] of [...dirProbeCache.entries()]) {
    if (matchesTargetOrChild(key) || matchesTargetOrChild(entry.realpath)) {
      dirProbeCache.delete(key)
    }
  }
}

function probeDirCached(rawPath: string): string | null {
  const key = resolve(rawPath)
  const now = Date.now()
  const cached = dirProbeCache.get(key)
  if (cached && now - cached.at < WORKSPACE_PATH_CACHE_TTL_MS) return cached.realpath
  dirProbeCache.delete(key)
  try {
    if (!existsSync(key)) return null
    const real = realpathSync(key)
    if (!statSync(real).isDirectory()) return null
    if (dirProbeCache.size >= 4096) dirProbeCache.clear()
    dirProbeCache.set(key, { at: now, realpath: real })
    return real
  } catch {
    return null
  }
}

export function localDirectory(path: string,create:boolean|'preview'=false,pluginWorkspace=false): string {
  if (!path || !isAbsolute(path)) throw new Error('请选择已存在的绝对路径文件夹')
  const resolvedPath = resolve(path)
  const directReal = probeDirCached(resolvedPath)
  let root: string
  if (directReal !== null) {
    root = directReal
  } else {
    let ancestor = resolvedPath
    while (!existsSync(ancestor)) ancestor = dirname(ancestor)
    if (!statSync(ancestor).isDirectory()) throw new Error('工作根目录必须是文件夹')
    root = resolve(realpathSync(ancestor), relative(ancestor, resolvedPath))
  }
  const rawAppHome = currentAppHome()
  const appHome = probeDirCached(rawAppHome) ?? (existsSync(rawAppHome) ? realpathSync(rawAppHome) : rawAppHome)
  if ((root === appHome || inside(appHome, root)) && !pluginWorkspace) {
    throw new Error('Forbidden: 请选择应用数据目录以外的文件夹')
  }
  if(create==='preview')return root
  if(create){mkdirSync(root,{recursive:true});invalidateWorkspacePathCache(root)}
  if(directReal === null && !existsSync(root))throw new Error('目标目录不存在，请选择已有文件夹或允许创建目录')
  return root
}

export function isReservedWorkspaceContainerPath(
  workspacesRoot: string,
  candidatePath: string,
  rawInputPath: string = candidatePath,
): boolean {
  if (!workspacesRoot || !candidatePath) return false
  const canonicalBase = canonicalizePath(workspacesRoot)
  const rawBase = resolve(workspacesRoot)
  for (const name of RESERVED_WORKSPACE_CONTAINERS) {
    const canonicalContainer = resolve(canonicalBase, name)
    const rawContainer = resolve(rawBase, name)
    if (
      isInside(canonicalContainer, candidatePath, { realpath: true, allowEqual: true }) ||
      isInside(rawContainer, rawInputPath, { realpath: false, allowEqual: true }) ||
      (rawInputPath !== candidatePath &&
        isInside(canonicalContainer, rawInputPath, { realpath: true, allowEqual: true }))
    ) {
      return true
    }
  }
  return false
}

export function localNewsChannelStorageEntries(): Array<{ channelId: string; directory: string }> {
  const out: Array<{ channelId: string; directory: string }> = []
  try {
    if (!existsSync(join(channelStoreDirectory, 'channels.sqlite'))) return out
    for (const row of channelRowsAll('SELECT channel_id, config FROM channel_storage')) {
      if (!row?.config) continue
      try {
        const parsed = typeof row.config === 'string' ? JSON.parse(row.config) : row.config
        if (parsed?.kind === 'local' && typeof parsed.directory === 'string' && parsed.directory.trim()) {
          out.push({ channelId: String(row.channel_id ?? ''), directory: parsed.directory.trim() })
        }
      } catch {
        /* ignore malformed row */
      }
    }
  } catch {
    /* ignore when channel store is unavailable */
  }
  return out
}

export function localEntityStorageDirectories(canonical?: (value: string) => string): string[] {
  const canon = canonical ?? ((value: string) => canonicalizePath(value))
  const dirs = new Set<string>()
  try {
    for (const grp of chatGroupsReadOnly().groups) {
      if (grp.storage?.kind === 'local' && typeof grp.storage.directory === 'string' && grp.storage.directory.trim()) {
        dirs.add(canon(grp.storage.directory.trim()))
      }
    }
  } catch {
    /* ignore catalog read errors */
  }
  for (const entry of localNewsChannelStorageEntries()) {
    dirs.add(canon(entry.directory))
  }
  return [...dirs]
}

export function hasLocalEntityStorageOverlap(
  candidatePath: string,
  entityDirs?: readonly string[],
  canonical?: (value: string) => string,
): boolean {
  if (!candidatePath) return false
  const dirs = entityDirs ?? localEntityStorageDirectories(canonical)
  if (!dirs.length) return false
  const candidateCanonical = canonical ? canonical(candidatePath) : canonicalizePath(candidatePath)
  for (const storageDir of dirs) {
    if (
      storageDir === candidateCanonical ||
      isInside(storageDir, candidateCanonical, { realpath: true, allowEqual: true }) ||
      isInside(candidateCanonical, storageDir, { realpath: true, allowEqual: false })
    ) {
      return true
    }
  }
  return false
}

export function assertNoLocalEntityStorageCollision(
  candidatePath: string,
  entityDirs?: readonly string[],
  canonical?: (value: string) => string,
): void {
  if (hasLocalEntityStorageOverlap(candidatePath, entityDirs, canonical)) {
    throw new Error('Forbidden: 员工工作空间不能与群组或频道存储目录重叠，请选择独立的专属工作目录')
  }
}

export function employeeWorkspace(
  store: Readonly<Store>,
  input: string,
  id?: string,
  create: boolean | 'preview' = false,
  directoryMode?: 'create'|'existing',
  canonicalCache?: Map<string, string>,
  ownerByCanonicalCwd?: Map<string, string | 'multiple'>,
  existingCard?: StoredSession,
  entityStorageDirs?: readonly string[],
): string {
  const existing = existingCard ?? (id ? store.sessions.find((card) => card.id === id) : undefined)
  const config=existing?employeeSettings(store,existing):{mode:'build' as const}
  if(config.mode==='cloud')return cloudDirectory(config,input)
  const work=config.mode==='work'
  const base=centralizedWorkspacesRoot(store),root=work?(existing?.pluginId?defaultPluginWorkspace(existing.pluginId):dirname(existing?.cwd??base)):base
  if (!input?.trim()) throw new Error('请选择员工的工作文件夹')
  const target = resolve(root, input)
  const targetInVerifiedPlugin = Boolean(work && existing?.pluginId && isVerifiedPluginWorkspacePath(existing.pluginId, target))
  if (!targetInVerifiedPlugin && isSensitiveOrDotfileHomePath(target, target)) {
    throw new Error('Forbidden: 员工工作空间不能使用系统凭证或用户主目录隐藏路径')
  }
  let targetReal = !directoryMode && !create ? probeDirCached(target) : null
  let prospective: string
  if (targetReal !== null) {
    prospective = targetReal
  } else {
    let ancestor = target
    while (!existsSync(ancestor)) ancestor = dirname(ancestor)
    const actualAncestor = probeDirCached(ancestor) ?? realpathSync(ancestor)
    if (probeDirCached(actualAncestor) === null && !statSync(actualAncestor).isDirectory()) throw new Error('员工工作空间必须是文件夹')
    prospective = ancestor === target ? actualAncestor : resolve(actualAncestor, relative(ancestor, target))
  }
  const canonical=(value:string)=>{
    let cached=canonicalCache?.get(value)
    if(cached!==undefined)return cached
    const dirHit=probeDirCached(value)
    cached=dirHit!==null?dirHit:canonicalizePath(value)
    canonicalCache?.set(value,cached)
    return cached
  }
  const appHome=canonical(currentAppHome()),userHome=canonical(homedir()),central=canonical(base),sourceRoot=canonical(applicationRoot())
  const prospectiveInPluginBase = Boolean(work && existing?.pluginId && isVerifiedPluginWorkspacePath(existing.pluginId, prospective))
  if(work&&existing?.pluginId&&prospective!==root&&!prospectiveInPluginBase)throw new Error('工作目录超出插件工作区范围')
  if((prospective===appHome||inside(appHome,prospective))&&!prospectiveInPluginBase) throw new Error('Forbidden: 员工工作空间不能使用应用数据目录')
  if(prospective===parse(prospective).root||prospective===userHome||prospective===central||prospective===sourceRoot||inside(sourceRoot,prospective)||isReservedWorkspaceContainerPath(base,prospective,target)) throw new Error('Forbidden: 员工必须使用独立的专属工作子目录')
  if (!prospectiveInPluginBase && isSensitiveOrDotfileHomePath(prospective, target)) {
    throw new Error('Forbidden: 员工工作空间不能使用系统凭证或用户主目录隐藏路径')
  }
  if (ownerByCanonicalCwd) {
    const owner = ownerByCanonicalCwd.get(prospective)
    if (owner !== undefined && owner !== id) {
      throw new Error('一个工作文件夹只能对应一名员工，请更换文件夹名称或选择其他目录')
    }
  } else {
    for (const card of store.sessions) {
      if (card.id === id||card.deleting||employeeSettings(store,card).mode==='cloud') continue
      const other = canonical(card.cwd)
      if (other===prospective) throw new Error('一个工作文件夹只能对应一名员工，请更换文件夹名称或选择其他目录')
    }
  }
  const resolvedEntityStorageDirs = entityStorageDirs ?? localEntityStorageDirectories(canonical)
  assertNoLocalEntityStorageCollision(prospective, resolvedEntityStorageDirs, canonical)
  if(directoryMode&&!['create','existing'].includes(directoryMode))throw new Error('目录方式必须为 create 或 existing')
  if(directoryMode==='create'&&existsSync(target))throw new Error('这个文件夹已存在，请更换文件夹名称或选择“绑定已有文件夹”')
  if(directoryMode==='existing'&&!existsSync(target))throw new Error('所选文件夹不存在，请绑定已有文件夹或选择默认生成')
  if(create==='preview')return prospective
  if (create) {
    mkdirSync(target, { recursive: true })
    invalidateWorkspacePathCache(target)
    targetReal = null
  }
  const cwd = targetReal ?? probeDirCached(target) ?? (() => {
    if(!existsSync(target))throw new Error('员工工作目录已不存在，请在员工资料中重新选择目录')
    const resolvedCwd = realpathSync(target)
    if(!statSync(resolvedCwd).isDirectory()) throw new Error('工作空间必须是真实文件夹')
    return resolvedCwd
  })()
  const cwdInPluginBase = Boolean(work && existing?.pluginId && isVerifiedPluginWorkspacePath(existing.pluginId, cwd))
  if((cwd===appHome||inside(appHome,cwd))&&!cwdInPluginBase) throw new Error('Forbidden: 员工工作空间不能使用应用数据目录')
  if(cwd===parse(cwd).root||cwd===userHome||cwd===central||cwd===sourceRoot||inside(sourceRoot,cwd)||isReservedWorkspaceContainerPath(base,cwd,target)) throw new Error('Forbidden: 员工必须使用独立的专属工作子目录')
  if (!cwdInPluginBase && isSensitiveOrDotfileHomePath(cwd, target)) {
    throw new Error('Forbidden: 员工工作空间不能使用系统凭证或用户主目录隐藏路径')
  }
  assertNoLocalEntityStorageCollision(cwd, resolvedEntityStorageDirs, canonical)
  return cwd
}

// Never reclaim a shared root, another owner's workspace, or a host connection file.
export function protectedMigrationPaths(
  store: Readonly<Store>,
  source: {kind:'local'|'remote'; hostId?:string},
  moving: {employee:string} | {group:string},
): string[] {
  const local = source.kind === 'local'
  const protectedPaths: string[] = []
  if (local) {
    const central = centralizedWorkspacesRoot(store)
    protectedPaths.push(central, ...RESERVED_WORKSPACE_CONTAINERS.map(name => join(central, name)))
    for (const host of listCloudHosts()) {
      for (const file of [host.identityFile, host.knownHosts, host.sshConfig]) {
        if (!file) continue
        try {
          protectedPaths.push(expandHomePath(file))
        } catch {
          protectedPaths.push(file)
        }
      }
    }
  }
  for (const card of store.sessions) {
    if (card.deleting || ('employee' in moving && card.id === moving.employee)) continue
    const cfg = employeeSettings(store, card)
    if (local ? cfg.mode !== 'cloud' : cfg.mode === 'cloud' && cfg.hostId === source.hostId) protectedPaths.push(card.cwd)
  }
  for (const {id, storage} of chatGroupsReadOnly().groups) {
    if (('group' in moving && id === moving.group) || !storage?.directory) continue
    if (storage.kind === source.kind && (local || storage.hostId === source.hostId)) protectedPaths.push(storage.directory)
  }
  if (local) {
    for (const entry of localNewsChannelStorageEntries()) {
      protectedPaths.push(entry.directory)
    }
  }
  return protectedPaths
}

// Omitted host keeps the source location. An explicit null or empty string selects Core.
export function employeeDestination(
  sourceHostId: string | undefined,
  sourceKind: EmployeeKind,
  engine: Engine,
  args: { hostId?: string | null; kind?: EmployeeKind },
) {
  if (args.kind !== undefined && args.kind !== 'worker' && args.kind !== 'cloud-native-worker') {
    throw Error('Only Local or Cloud Native Worker employees are supported')
  }
  const explicitLocal = args.hostId === null || args.hostId === ''
  const targetHostId = explicitLocal ? undefined : args.hostId?.trim() || sourceHostId
  const inheritNative = targetHostId && sourceKind === 'cloud-native-worker' && (engine === 'codex' || engine === 'claude')
  const targetKind: EmployeeKind = args.kind ?? (inheritNative ? 'cloud-native-worker' : 'worker')
  return { explicitLocal, targetHostId, targetKind }
}

export function executionEmployee(store:Readonly<Store>,card:StoredSession):StoredSession {
  const config=employeeSettings(store,card)
  return {...card,remote:config.mode==='cloud'&&config.remote?{...config.remote,directory:card.cwd}:null}
}
export function cloudDirectory(settings:TeamSettings,input:string):string {
  const remote=remoteTarget(settings.remote)
  if(!remote)throw new Error('云主机员工缺少主机连接配置')
  const paths=remote.os==='windows'?win32:posix,root=paths.resolve(remote.directory),target=paths.resolve(root,input),part=paths.relative(root,target)
  if(/[\0\r\n]/.test(input)||(!paths.isAbsolute(input)&&(part==='..'||part.startsWith('..'+paths.sep))))throw new Error('云端员工目录路径无效')
  return target
}
export function cloudRelative(settings:TeamSettings,input:string){const paths=settings.remote?.os==='windows'?win32:posix;return paths.relative(settings.remote!.directory,cloudDirectory(settings,input)).split(paths.sep).join('/')||'.'}
export function workspaceStatus(
  store: Readonly<Store>,
  card: StoredSession,
  canonicalCache?: Map<string, string>,
  ownerByCanonicalCwd?: Map<string, string | 'multiple'>,
  entityStorageDirs?: readonly string[],
): StoredSession {
  const resolved=executionEmployee(store,card)
  try { employeeWorkspace(store,card.cwd,card.id,false,undefined,canonicalCache,ownerByCanonicalCwd,card,entityStorageDirs); return {...resolved,workspaceError:undefined} }
  catch(error){return {...resolved,workspaceError:error instanceof Error?error.message:String(error)}}
}
export function workspaceStatuses(store: Readonly<Store>): StoredSession[] {
  const root = centralizedWorkspacesRoot(store)
  const now = Date.now()
  if (Object.isFrozen(store)) {
    const cached = workspaceStatusesCache.get(store)
    if (cached && cached.epoch === workspacePathEpoch && cached.root === root && now - cached.at < WORKSPACE_STATUSES_TTL_MS) {
      return cached.result.slice()
    }
  }
  const canonicalCache = new Map<string, string>()
  const canonical = (value: string) => {
    let hit = canonicalCache.get(value)
    if (hit !== undefined) return hit
    const dirHit = probeDirCached(value)
    hit = dirHit !== null ? dirHit : canonicalizePath(value)
    canonicalCache.set(value, hit)
    return hit
  }
  const ownerByCanonicalCwd = new Map<string, string | 'multiple'>()
  for (const card of store.sessions) {
    if (card.deleting || employeeSettings(store, card).mode === 'cloud') continue
    const other = canonical(card.cwd)
    const prev = ownerByCanonicalCwd.get(other)
    ownerByCanonicalCwd.set(other, prev === undefined || prev === card.id ? card.id : 'multiple')
  }
  const entityStorageDirs = localEntityStorageDirectories(canonical)
  const result = store.sessions.map((card) => workspaceStatus(store, card, canonicalCache, ownerByCanonicalCwd, entityStorageDirs))
  if (Object.isFrozen(store)) {
    workspaceStatusesCache.set(store, { at: now, epoch: workspacePathEpoch, root, result })
  }
  return result
}

/** Creation defaults to <workspacesRoot>/<english-slug>; explicit folderName or bind remains supported. */
export function chooseEmployeeWorkspace(store:Readonly<Store>,title:string,folderName?:string,input?:string,mode?:string,id?:string,preview=false):string {
  if(mode!==undefined&&!['default','bind','create','existing'].includes(mode))throw new Error('请选择默认生成或绑定已有文件夹')
  if(mode==='default'||(!mode&&!input)) {
    const root=centralizedWorkspacesRoot(store)
    const explicitName=folderName?.trim()
    let rawName:string
    if(explicitName){
      rawName=storageFolderName(explicitName)
    }else{
      const baseSlug=employeeFolderSlug(String(title??''))
      const ownCard=id?store.sessions.find(c=>c.id===id):undefined
      const ownCanonical=ownCard?.cwd?canonicalizePath(ownCard.cwd):undefined
      const activePaths=new Set(
        store.sessions
          .filter(c=>c.id!==id&&!c.deleting&&employeeSettings(store,c).mode!=='cloud')
          .map(c=>canonicalizePath(c.cwd)),
      )
      const entityDirs=localEntityStorageDirectories()
      for(const dir of entityDirs)activePaths.add(dir)
      rawName=allocateUniqueSlugSync(
        baseSlug,
        candidate=>{
          const candPath=resolve(root,candidate)
          const candCanonical=canonicalizePath(candPath)
          if(ownCanonical&&ownCanonical===candCanonical)return false
          if(activePaths.has(candCanonical)||hasLocalEntityStorageOverlap(candCanonical,entityDirs))return true
          return existsSync(candPath)
        },
        id??title,
      )
    }
    if(!rawName||rawName==='.'||rawName==='..'||/[\\/\0]/.test(rawName))throw new Error('默认文件夹名称不能含路径分隔符，请修改员工或文件夹名称')
    const target=resolve(root,rawName)
    if(input&&resolve(root,input)!==target)throw new Error('默认工作目录由集中工作区和文件夹名生成，不能同时指定其他路径')
    const own=id&&store.sessions.find(c=>c.id===id)?.cwd===target
    return employeeWorkspace(store,target,id,preview?'preview':true,own?'existing':'create')
  }
  const existing=mode==='bind'||mode==='existing'
  return employeeWorkspace(store,input||'',id,preview?'preview':!existing,existing?'existing':mode==='create'?'create':undefined)
}

/** Suggest a collision-safe normalized path for employees, groups, bot-channels, or news channels (local or cloud). */
export function suggestStoragePath(
  store: Readonly<Store>,
  args: {
    title?: string
    name?: string
    folderName?: string
    path?: string
    cwd?: string
    directory?: string
    remoteDir?: string
    directoryMode?: string
    mode?: string
    hostId?: string | null
    entityKind?: MigrationEntityKind
    entityId?: string
  },
): { path: string; folderName: string; parentDirectory: string; hostId?: string; kind: 'local' | 'remote' } {
  const entityKind: MigrationEntityKind = args.entityKind ?? 'employee'
  const label = String(args.title ?? args.name ?? entityKind).trim() || entityKind
  const explicitFolder = args.folderName?.trim()
  const dirMode = args.directoryMode ?? args.mode
  const hostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : undefined
  const bucket = entityBucketSubdir(entityKind)
  const fallback =
    entityKind === 'employee' ? 'employee' : entityKind === 'group' ? 'group' : entityKind === 'bot-channel' ? 'channel' : 'channel'

  const baseSlug = explicitFolder
    ? storageFolderName(explicitFolder)
    : entityKind === 'employee'
      ? employeeFolderSlug(label)
      : normalizeFolderSlug(label, fallback, 64)

  if (hostId) {
    const remoteBaseInput = args.remoteDir?.trim() || args.directory?.trim() || (dirMode === 'bind' ? args.path?.trim() : undefined)
    const targetHost = cloudHostTarget(hostId, remoteBaseInput || undefined)
    const paths = targetHost.os === 'windows' ? win32 : posix
    if (dirMode === 'bind') {
      const boundPath = args.path?.trim() || args.remoteDir?.trim() || args.directory?.trim() || targetHost.directory
      return {
        path: boundPath,
        folderName: paths.basename(boundPath) || baseSlug,
        parentDirectory: paths.dirname(boundPath),
        hostId,
        kind: 'remote',
      }
    }
    const parentDir = remoteBaseInput
      ? paths.resolve(targetHost.directory)
      : bucket
        ? paths.join(paths.resolve(targetHost.directory), bucket)
        : paths.resolve(targetHost.directory)

    const usedRemote = new Set<string>()
    for (const card of store.sessions) {
      if (!card.deleting && card.id !== args.entityId && employeeSettings(store, card).hostId === hostId) {
        usedRemote.add(normalizeRemotePath(targetHost.os, paths.resolve(card.cwd)))
      }
    }
    try {
      for (const grp of chatGroupsReadOnly().groups) {
        if (grp.id !== args.entityId && grp.storage?.kind === 'remote' && grp.storage.hostId === hostId) {
          usedRemote.add(normalizeRemotePath(targetHost.os, paths.resolve(grp.storage.directory)))
        }
      }
    } catch {
      /* ignore catalog read errors in suggestion preview */
    }
    const chosenName = explicitFolder
      ? baseSlug
      : allocateUniqueSlugSync(
          baseSlug,
          (candidate) => usedRemote.has(normalizeRemotePath(targetHost.os, paths.resolve(parentDir, candidate))),
          args.entityId ?? label,
        )
    const full = cloudDirectory({ mode: 'cloud', hostId, directory: parentDir, remote: { ...targetHost, directory: parentDir } }, chosenName)
    return { path: full, folderName: chosenName, parentDirectory: parentDir, hostId, kind: 'remote' }
  }

  if (entityKind === 'employee' && dirMode === 'bind') {
    const chosen = chooseEmployeeWorkspace(store, label, args.folderName, args.path ?? args.cwd, 'bind', args.entityId, true)
    return { path: chosen, folderName: chosen.split(sep).pop() || baseSlug, parentDirectory: dirname(chosen), kind: 'local' }
  }

  const explicitParent = args.directory?.trim() || (dirMode === 'bind' ? (args.path ?? args.cwd)?.trim() : undefined)
  if (dirMode === 'bind' && explicitParent) {
    const resolvedDir = resolve(explicitParent)
    return {
      path: resolvedDir,
      folderName: resolvedDir.split(sep).pop() || baseSlug,
      parentDirectory: dirname(resolvedDir),
      kind: 'local',
    }
  }

  const parentDir = explicitParent ? resolve(explicitParent) : defaultLocalEntityRoot(store, entityKind)
  const usedLocal = new Set<string>()
  let selfCurrentLocal: string | undefined
  for (const card of store.sessions) {
    if (card.deleting || employeeSettings(store, card).mode === 'cloud') continue
    const cardPath = existsSync(card.cwd) ? realpathSync(card.cwd) : resolve(card.cwd)
    if (card.id === args.entityId) {
      if (entityKind === 'employee') selfCurrentLocal = cardPath
    } else {
      usedLocal.add(cardPath)
    }
  }
  try {
    for (const grp of chatGroupsReadOnly().groups) {
      if (grp.storage?.kind !== 'local' || !grp.storage.directory) continue
      const grpPath = existsSync(grp.storage.directory) ? realpathSync(grp.storage.directory) : resolve(grp.storage.directory)
      if (grp.id === args.entityId) {
        if (entityKind === 'group' || entityKind === 'bot-channel') selfCurrentLocal = grpPath
      } else {
        usedLocal.add(grpPath)
      }
    }
  } catch {
    /* ignore */
  }
  for (const entry of localNewsChannelStorageEntries()) {
    const chanPath = existsSync(entry.directory) ? realpathSync(entry.directory) : resolve(entry.directory)
    if (entry.channelId === args.entityId && entityKind === 'channel') selfCurrentLocal = chanPath
    else usedLocal.add(chanPath)
  }
  const chosenName = explicitFolder
    ? baseSlug
    : allocateUniqueSlugSync(
        baseSlug,
        (candidate) => {
          const candPath = resolve(parentDir, candidate)
          const exists = existsSync(candPath)
          const canonical = exists ? realpathSync(candPath) : candPath
          if (selfCurrentLocal && canonical === selfCurrentLocal) return false
          return usedLocal.has(canonical) || exists
        },
        args.entityId ?? label,
      )
  const full = resolve(parentDir, chosenName)
  return { path: full, folderName: chosenName, parentDirectory: parentDir, kind: 'local' }
}
