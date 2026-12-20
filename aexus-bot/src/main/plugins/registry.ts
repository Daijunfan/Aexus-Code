import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PluginDescriptor, PluginManifest } from '../../shared/plugins'
import { APP_HOME } from '../../shared/protocol'
import { rolePolicy } from '../../shared/roles'
import { atomicJson, readJson } from '../atomic-file'
import { isInside, safeLstat } from '../fs/path-guard'
import { fileVersion, readSourceText } from '../read-cache'
import { requestContext } from '../request-context'
import { applicationRoot } from '../resources'

export type PluginPackageDigests = {
  algorithm: 'sha256'
  files: Record<string, string>
  treeHash: string
}

type LegacyPluginDigests = {
  manifest: string
  runtime: string
  schema: string
  cli: string
  renderer: string
}

type PluginInstallReceipt = {
  pluginId: string
  version: string
  source: string
  installedAt: number
  digests: PluginPackageDigests | LegacyPluginDigests
}

const MAX_PLUGIN_FILE_BYTES = 32 * 1024 * 1024

const descriptorCache = new Map<
  string,
  {
    manifestVersion: string
    entries: { relative: string; canonical: string; version: string }[]
    plugin: PluginDescriptor
  }
>()

export const PLUGIN_MANIFEST = 'aexus-bot.plugin.json'
const INSTALL_RECEIPTS_FILE = '.install-receipts.json'

let installAuthorizer: (() => void) | null = null
export function setPluginInstallAuthorizer(authorizer: () => void): void {
  installAuthorizer = authorizer
}

function appHomeRoot(): string {
  return process.env.AEXUS_BOT_HOME ? path.resolve(process.env.AEXUS_BOT_HOME) : APP_HOME
}

export function builtinPluginsRoot(): string {
  const resources = process.resourcesPath
  return (
    process.env.AEXUS_BOT_BUILTIN_PLUGINS ||
    (resources && fs.existsSync(path.join(resources, 'plugins'))
      ? path.join(resources, 'plugins')
      : path.join(applicationRoot(), 'build/plugins'))
  )
}

export function userPluginsRoot(): string {
  return path.join(appHomeRoot(), 'plugins')
}

function installReceiptsPath(): string {
  return path.join(userPluginsRoot(), INSTALL_RECEIPTS_FILE)
}

function requireInstallAdministrator(): void {
  if (installAuthorizer) {
    installAuthorizer()
    return
  }
  const caller = requestContext()
  const { principal } = caller
  if (principal.kind === 'operator') return
  const employeeId = principal.employeeId
  const sessionsFile = path.join(appHomeRoot(), 'sessions.json')
  let sessions: Array<{ id?: string; managementRole?: string; deleting?: boolean }> = []
  if (fs.existsSync(sessionsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))
      if (Array.isArray(parsed?.sessions)) sessions = parsed.sessions
    } catch {}
  }
  const card = sessions.find((s) => s.id === employeeId && !s.deleting)
  if (!rolePolicy(card?.managementRole as any).appAdministrator) {
    throw Error('Only the user or a Secretary may administer the application')
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function toRelPosix(rootDir: string, targetFile: string): string {
  return path.relative(rootDir, targetFile).split(path.sep).join('/')
}

/**
 * Deterministic full-package walk & SHA-256 digest calculation (`CAT2-02` / `R2-SEC-02`):
 * - Hashes every regular file inside `pluginRoot` (excluding `workspaces/` and `.install-receipts.json`).
 * - Rejects symlinks, FIFOs/sockets/devices, and files > 32 MiB.
 */
export function computePluginDigests(pluginRoot: string): PluginPackageDigests {
  const rootStat = safeLstat(pluginRoot)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Plugin source must be a real directory without symbolic links')
  }
  const canonicalRoot = fs.realpathSync(pluginRoot)
  const files: Record<string, string> = {}

  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (dir === canonicalRoot && (entry.name === 'workspaces' || entry.name === INSTALL_RECEIPTS_FILE)) {
        continue
      }
      const full = path.join(dir, entry.name)
      const relPosix = toRelPosix(canonicalRoot, full)
      const st = safeLstat(full)
      if (!st || st.isSymbolicLink()) {
        throw new Error(`Plugin entry escapes its package via symbolic link: ${relPosix}`)
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        if (st.size > MAX_PLUGIN_FILE_BYTES) {
          throw new Error(`Plugin file exceeds 32 MiB limit: ${relPosix}`)
        }
        files[relPosix] = sha256File(full)
      } else {
        throw new Error(`Plugin package contains unsupported special file: ${relPosix}`)
      }
    }
  }

  walk(canonicalRoot)

  const treeHasher = createHash('sha256')
  const sortedKeys = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const relPosix of sortedKeys) {
    treeHasher.update(`${relPosix}\0${files[relPosix]}\n`, 'utf8')
  }

  return {
    algorithm: 'sha256',
    files,
    treeHash: treeHasher.digest('hex'),
  }
}

function builtinPluginIds(): Set<string> {
  const ids = new Set<string>()
  const root = builtinPluginsRoot()
  if (!fs.existsSync(root)) return ids
  const directories = fs.existsSync(path.join(root, PLUGIN_MANIFEST))
    ? [root]
    : fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => path.join(root, e.name))
  for (const dir of directories) {
    const manifestPath = path.join(dir, PLUGIN_MANIFEST)
    if (!fs.existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PluginManifest
      if (typeof manifest?.id === 'string' && manifest.id) ids.add(manifest.id)
    } catch {}
  }
  return ids
}

export function isTrustedBuiltinPlugin(plugin: Pick<PluginDescriptor, 'directory'>): boolean {
  const builtinRoot = builtinPluginsRoot()
  if (!fs.existsSync(builtinRoot)) return false
  return isInside(builtinRoot, plugin.directory, { allowEqual: true, realpath: true })
}

export function isUserInstalledPlugin(plugin: Pick<PluginDescriptor, 'directory'>): boolean {
  const userRoot = userPluginsRoot()
  if (!fs.existsSync(userRoot)) return false
  return isInside(userRoot, plugin.directory, { realpath: true })
}

export function isTrustedPluginSource(plugin: Pick<PluginDescriptor, 'directory'>): boolean {
  return !isUserInstalledPlugin(plugin) && isTrustedBuiltinPlugin(plugin)
}

function isFullPackageDigests(digests: PluginInstallReceipt['digests']): digests is PluginPackageDigests {
  return (
    Boolean(digests) &&
    typeof digests === 'object' &&
    (digests as PluginPackageDigests).algorithm === 'sha256' &&
    typeof (digests as PluginPackageDigests).treeHash === 'string' &&
    Boolean((digests as PluginPackageDigests).files) &&
    typeof (digests as PluginPackageDigests).files === 'object'
  )
}

/**
 * Verifies 1-to-1 package integrity of an installed plugin against `.install-receipts.json`.
 * Rejects modified files, deleted files, symlinks, and any extra unhashed files injected post-install.
 */
export function verifyPluginIntegrity(pluginRoot: string, manifestOverride?: PluginManifest): void {
  const rootStat = safeLstat(pluginRoot)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Installed plugin integrity verification failed: invalid directory')
  }
  const canonicalDir = fs.realpathSync(pluginRoot)
  const manifestPath = path.join(canonicalDir, PLUGIN_MANIFEST)
  if (!fs.existsSync(manifestPath) || safeLstat(manifestPath)?.isSymbolicLink()) {
    throw new Error('Installed plugin integrity verification failed: missing manifest')
  }
  const manifest = manifestOverride ?? (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PluginManifest)
  if (process.env.AEXUS_BOT_ALLOW_PLUGIN_SHADOW !== '1' && builtinPluginIds().has(manifest.id)) {
    throw new Error(`Installed plugin cannot shadow built-in plugin: ${manifest.id}`)
  }
  const receiptsFile = installReceiptsPath()
  if (!fs.existsSync(receiptsFile) || safeLstat(receiptsFile)?.isSymbolicLink()) {
    throw new Error(`Installed plugin integrity receipt missing: ${manifest.id}`)
  }
  const receipts = readJson<Record<string, PluginInstallReceipt>>(receiptsFile, () => ({}))
  const receipt = receipts[manifest.id]
  if (!receipt || receipt.pluginId !== manifest.id || receipt.version !== manifest.version || !receipt.digests) {
    throw new Error(`Installed plugin integrity receipt mismatch: ${manifest.id}`)
  }

  let actual: PluginPackageDigests
  try {
    actual = computePluginDigests(canonicalDir)
  } catch (err) {
    throw new Error(`Installed plugin integrity verification failed: ${manifest.id} (${(err as Error).message})`)
  }

  if (isFullPackageDigests(receipt.digests)) {
    const expectedFiles = receipt.digests.files
    const actualKeys = Object.keys(actual.files)
    const expectedKeys = Object.keys(expectedFiles)
    if (
      actual.treeHash !== receipt.digests.treeHash ||
      actualKeys.length !== expectedKeys.length ||
      actualKeys.some((k) => actual.files[k] !== expectedFiles[k])
    ) {
      throw new Error(`Installed plugin integrity verification failed: ${manifest.id}`)
    }
    return
  }

  // Legacy 5-entry receipt fallback: verify declared hashes AND fail closed if any extra unhashed executable/HTML files exist.
  const legacy = receipt.digests
  const norm = (rel: string) => toRelPosix(canonicalDir, pluginFile(canonicalDir, rel))
  const declaredMap = new Map<string, string>([
    [PLUGIN_MANIFEST, legacy.manifest],
    [norm(manifest.runtime), legacy.runtime],
    [norm(manifest.schema), legacy.schema],
    [norm(manifest.cli), legacy.cli],
    [norm(manifest.renderer), legacy.renderer],
  ])
  for (const [rel, expectedHash] of declaredMap) {
    if (!expectedHash || actual.files[rel] !== expectedHash) {
      throw new Error(`Installed plugin integrity verification failed: ${manifest.id}`)
    }
  }
  const docRel = norm(manifest.documentation)
  for (const rel of Object.keys(actual.files)) {
    if (!declaredMap.has(rel) && rel !== docRel) {
      throw new Error(`Installed plugin integrity verification failed (unhashed package file ${rel}): ${manifest.id}`)
    }
  }
}

function assertNoSymlinksInPackage(rootDir: string): void {
  const rootStat = safeLstat(rootDir)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Plugin source must be a real directory without symbolic links')
  }
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (dir === rootDir && (entry.name === 'workspaces' || entry.name === INSTALL_RECEIPTS_FILE)) continue
      const full = path.join(dir, entry.name)
      const st = safeLstat(full)
      if (!st || st.isSymbolicLink()) {
        throw new Error(`Plugin entry escapes its package via symbolic link: ${entry.name}`)
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        if (st.size > MAX_PLUGIN_FILE_BYTES) {
          throw new Error(`Plugin file exceeds 32 MiB limit: ${entry.name}`)
        }
      } else {
        throw new Error(`Plugin package contains unsupported special file: ${entry.name}`)
      }
    }
  }
  walk(rootDir)
}

export function pluginFile(directory: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes('\0')) {
    throw new Error('Plugin paths must be relative')
  }
  const segments = relative.split(/[\\/]+/).filter(Boolean)
  if (!segments.length || segments.some((s) => s === '..')) {
    throw new Error('Plugin entry escapes its package')
  }
  if (safeLstat(directory)?.isSymbolicLink()) {
    throw new Error('Plugin entry escapes its package')
  }
  const root = fs.realpathSync(directory)
  let cursor = root
  for (const seg of segments) {
    if (seg === '.') continue
    cursor = path.join(cursor, seg)
    const st = safeLstat(cursor)
    if (!st || st.isSymbolicLink()) {
      throw new Error('Plugin entry escapes its package')
    }
  }
  const file = fs.realpathSync(path.resolve(root, relative))
  if (!file.startsWith(root + path.sep) || !fs.statSync(file).isFile()) {
    throw new Error('Plugin entry escapes its package')
  }
  return file
}

export function readPlugin(directory: string): PluginDescriptor {
  if (safeLstat(directory)?.isSymbolicLink()) throw new Error('Plugin entry escapes its package')
  directory = fs.realpathSync(directory)
  const manifestFile = path.join(directory, PLUGIN_MANIFEST)
  if (safeLstat(manifestFile)?.isSymbolicLink()) throw new Error('Plugin entry escapes its package')
  const userRoot = userPluginsRoot()
  const isUserInstalled = fs.existsSync(userRoot) && isInside(userRoot, directory, { realpath: true })
  const manifestVersion = fileVersion(manifestFile)
  const previous = descriptorCache.get(directory)
  if (
    previous?.manifestVersion === manifestVersion &&
    previous.entries.every((entry) => pluginFile(directory, entry.relative) === entry.canonical && fileVersion(entry.canonical) === entry.version)
  ) {
    if (isUserInstalled) verifyPluginIntegrity(directory, previous.plugin)
    return structuredClone(previous.plugin)
  }
  const manifest = JSON.parse(readSourceText(manifestFile)) as PluginManifest
  if (manifest.schemaVersion !== 1) throw new Error('Unsupported plugin schemaVersion')
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id) || !manifest.name || !manifest.version) throw new Error('Invalid plugin identity')
  if (manifest.scope && !['workspace', 'application'].includes(manifest.scope)) throw new Error('Invalid plugin scope')
  if (manifest.defaultWorkspace !== undefined && !['default', 'collection'].includes(manifest.defaultWorkspace)) {
    throw new Error('Invalid plugin defaultWorkspace')
  }
  if (manifest.workspaceDirectory && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(manifest.workspaceDirectory)) {
    throw new Error('Invalid plugin workspaceDirectory')
  }
  for (const key of ['runtime', 'renderer', 'cli', 'documentation', 'schema'] as const) pluginFile(directory, manifest[key])
  const schema = JSON.parse(readSourceText(pluginFile(directory, manifest.schema)))
  if (
    schema.schemaVersion !== 1 ||
    schema.pluginId !== manifest.id ||
    schema.version !== manifest.version ||
    !Array.isArray(schema.commands) ||
    !schema.commands.length ||
    schema.commands.some(
      (c: any) =>
        (c.agentAccess !== undefined && !['workspace', 'operator'].includes(c.agentAccess)) ||
        typeof c.method !== 'string' ||
        !c.method.trim() ||
        typeof c.description !== 'string' ||
        !c.description.trim(),
    ) ||
    new Set(schema.commands.map((c: any) => c.method)).size !== schema.commands.length
  ) {
    throw new Error('Invalid plugin command schema: every plugin must declare its CLI API')
  }
  const docs = readSourceText(pluginFile(directory, manifest.documentation))
  if (!docs.startsWith('---\n') || !/^schema: aexus-bot\.cli\/v1$/m.test(docs) || !docs.includes(`plugin: ${manifest.id}\n`)) {
    throw new Error('Plugin documentation must declare aexus-bot.cli/v1 and its plugin ID')
  }
  for (const heading of ['## Purpose', '## Workspace', '## Quick start', '## Commands', '## Files', '## Errors', '## Compatibility']) {
    if (!docs.split('\n').includes(heading)) throw new Error(`Plugin documentation missing ${heading}`)
  }
  if (isUserInstalled) {
    verifyPluginIntegrity(directory, manifest)
  }
  const plugin = { ...manifest, directory }
  const entries = (['runtime', 'renderer', 'cli', 'documentation', 'schema'] as const).map((key) => {
    const relative = manifest[key]
    const canonical = pluginFile(directory, relative)
    return { relative, canonical, version: fileVersion(canonical) }
  })
  descriptorCache.delete(directory)
  descriptorCache.set(directory, { manifestVersion, entries, plugin })
  if (descriptorCache.size > 64) descriptorCache.delete(descriptorCache.keys().next().value!)
  return structuredClone(plugin)
}

export function pluginDirectories(): string[] {
  return [
    builtinPluginsRoot(),
    userPluginsRoot(),
    ...(process.env.AEXUS_BOT_PLUGIN_DIRS || '').split(path.delimiter).filter(Boolean),
  ]
}

export function listPlugins(): PluginDescriptor[] {
  const found = new Map<string, PluginDescriptor>()
  const builtinRoot = builtinPluginsRoot()
  const userRoot = userPluginsRoot()
  const builtinIds = new Set<string>()
  const allowShadow = process.env.AEXUS_BOT_ALLOW_PLUGIN_SHADOW === '1'
  for (const root of pluginDirectories()) {
    if (!fs.existsSync(root)) continue
    const isBuiltin = path.resolve(root) === path.resolve(builtinRoot)
    const isUser = path.resolve(root) === path.resolve(userRoot)
    const directories = fs.existsSync(path.join(root, PLUGIN_MANIFEST))
      ? [root]
      : fs
          .readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.isSymbolicLink())
          .map((e) => path.join(root, e.name))
    for (const directory of directories) {
      if (!fs.existsSync(path.join(directory, PLUGIN_MANIFEST))) continue
      if (isUser) {
        try {
          const plugin = readPlugin(directory)
          if (!allowShadow && builtinIds.has(plugin.id)) continue
          found.set(plugin.id, plugin)
        } catch {
          continue
        }
      } else {
        const plugin = readPlugin(directory)
        if (isBuiltin) {
          builtinIds.add(plugin.id)
          found.set(plugin.id, plugin)
        } else if (allowShadow || !builtinIds.has(plugin.id)) {
          found.set(plugin.id, plugin)
        }
      }
    }
  }
  return [...found.values()]
}

export function requirePlugin(id: string): PluginDescriptor {
  const plugin = listPlugins().find((p) => p.id === id)
  if (plugin) return plugin
  if (/^[a-z][a-z0-9-]*$/.test(id)) {
    const candidate = path.join(userPluginsRoot(), id)
    if (fs.existsSync(path.join(candidate, PLUGIN_MANIFEST))) {
      return readPlugin(candidate)
    }
  }
  throw new Error(`Plugin not installed: ${id}`)
}

export function installPlugin(source: string): PluginDescriptor {
  requireInstallAdministrator()
  assertNoSymlinksInPackage(source)
  const plugin = readPlugin(source)
  if (process.env.AEXUS_BOT_ALLOW_PLUGIN_SHADOW !== '1' && builtinPluginIds().has(plugin.id)) {
    throw new Error(`Cannot shadow built-in plugin: ${plugin.id}`)
  }
  const root = userPluginsRoot()
  const directory = path.join(root, plugin.id)
  if (safeLstat(directory) || fs.existsSync(directory)) {
    throw new Error('Plugin already installed; remove it before installing a replacement')
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const stage = `${directory}.stage-${process.pid}-${Date.now()}`
  try {
    fs.cpSync(plugin.directory, stage, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: (src) => {
        const relFirst = path.relative(plugin.directory, src).split(path.sep)[0]
        return relFirst !== 'workspaces' && relFirst !== INSTALL_RECEIPTS_FILE && relFirst !== 'source-location.json'
      },
    })
    assertNoSymlinksInPackage(stage)
    fs.renameSync(stage, directory)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
  const canonicalDir = fs.realpathSync(directory)
  const digests = computePluginDigests(canonicalDir)
  const receiptsFile = installReceiptsPath()
  const receipts = readJson<Record<string, PluginInstallReceipt>>(receiptsFile, () => ({}))
  receipts[plugin.id] = {
    pluginId: plugin.id,
    version: plugin.version,
    source: plugin.directory,
    installedAt: Date.now(),
    digests,
  }
  atomicJson(receiptsFile, receipts, true)
  descriptorCache.delete(canonicalDir)
  return readPlugin(directory)
}

export function pluginMethodReadOnly(id: string, method: string) {
  const plugin = requirePlugin(id)
  const schema = JSON.parse(readSourceText(pluginFile(plugin.directory, plugin.schema)))
  return schema.commands.find((command: any) => command.method === method)?.mutates === false
}
