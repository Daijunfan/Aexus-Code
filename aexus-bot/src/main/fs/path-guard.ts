import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type PathInsideOptions = {
  /** Allow `candidate` to resolve to the exact same path as `root`. Default: false (strict descendant). */
  allowEqual?: boolean
  /**
   * Canonicalize paths (including symlinked ancestors, macOS `/var` -> `/private/var` aliases,
   * and dangling symlink targets) before comparing. Default: false.
   * Required (`realpath: true`) for all authorization and filesystem security boundaries.
   */
  realpath?: boolean
}

export type ResolveSafePathOptions = {
  /** Reject reserved metadata segments (`.aexus-bot`, `.margin-reader`) case-insensitively. */
  rejectReserved?: boolean
}

export type SafeScreenshotPathOptions = {
  appHome: string
  appRoot: string
  isPackaged?: boolean
}

export type SafeLocalDestinationOptions = {
  appHome?: string
  appRoot?: string
  homeDir?: string
  isOperator?: boolean
  extraDeniedHomeRelPaths?: readonly string[]
}

const RESERVED_SEGMENTS = new Set(['.aexus-bot', '.margin-reader'])
const MAX_SYMLINK_DEPTH = 40

const DEFAULT_SENSITIVE_HOME_REL_PATHS: readonly string[] = [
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
  path.join('.config', 'gh'),
  path.join('.config', 'gcloud'),
  path.join('.config', 'autostart'),
  path.join('Library', 'Keychains'),
  path.join('Library', 'Cookies'),
  path.join('Library', 'Safari'),
  path.join('Library', 'LaunchAgents'),
  path.join('Library', 'LaunchDaemons'),
  path.join('Library', 'Preferences'),
  path.join('Library', 'Application Support'),
]

let cachedDefaultAppRoot: { key: string; root: string | undefined } | null = null

function resolveDefaultAppRoot(): string | undefined {
  const dirHint = typeof __dirname === 'string' ? __dirname : ''
  const envRoot = process.env.AEXUS_BOT_PACKAGE_ROOT ?? ''
  const cwdHint = process.cwd()
  const key = `${dirHint}\0${envRoot}\0${cwdHint}`
  if (cachedDefaultAppRoot && cachedDefaultAppRoot.key === key) return cachedDefaultAppRoot.root
  for (const start of [dirHint, envRoot, cwdHint].filter(Boolean)) {
    for (let current = start; ; current = path.dirname(current)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(current, 'package.json'), 'utf8'))
        if (pkg?.name === 'aexus-bot') {
          cachedDefaultAppRoot = { key, root: current }
          return current
        }
      } catch {}
      const parent = path.dirname(current)
      if (parent === current) break
    }
  }
  cachedDefaultAppRoot = { key, root: undefined }
  return undefined
}

export function safeLstat(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  }
}

export function hasReservedMetadataSegment(relPath: string): boolean {
  if (!relPath) return false
  return relPath.split(/[\\/]+/).some((seg) => RESERVED_SEGMENTS.has(seg.toLowerCase()))
}

export function canonicalizePath(target: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw Object.assign(Error('Too many levels of symbolic links'), { code: 'ELOOP' })
  }
  const abs = path.resolve(target)
  try {
    return fs.realpathSync(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') throw err
  }
  const suffix: string[] = []
  let cursor = abs
  let lstat = safeLstat(cursor)
  while (!lstat) {
    const parent = path.dirname(cursor)
    if (parent === cursor) return abs
    suffix.unshift(path.basename(cursor))
    cursor = parent
    lstat = safeLstat(cursor)
  }
  if (lstat.isSymbolicLink()) {
    try {
      const resolved = fs.realpathSync(cursor)
      return suffix.length ? path.join(resolved, ...suffix) : resolved
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') throw err
      const linkTarget = fs.readlinkSync(cursor)
      const canonicalParent = canonicalizePath(path.dirname(cursor), depth + 1)
      const nextTarget = path.resolve(canonicalParent, linkTarget)
      const combined = suffix.length ? path.join(nextTarget, ...suffix) : nextTarget
      return canonicalizePath(combined, depth + 1)
    }
  }
  try {
    const resolved = fs.realpathSync(cursor)
    return suffix.length ? path.join(resolved, ...suffix) : resolved
  } catch {
    return abs
  }
}

/**
 * Canonical path containment check.
 * By default (`allowEqual: false, realpath: false`) preserves exact lexical `workspaces.inside()` semantics.
 * Enable `realpath: true` for security boundaries where symlink escapes, dangling symlinks, or macOS `/var` -> `/private/var` aliases apply.
 */
export function isInside(root: string, candidate: string, options: PathInsideOptions = {}): boolean {
  let lhs: string
  let rhs: string
  if (options.realpath) {
    try {
      lhs = canonicalizePath(root)
      rhs = canonicalizePath(candidate)
    } catch {
      return false
    }
  } else {
    lhs = path.resolve(root)
    rhs = path.resolve(candidate)
  }
  const rel = path.relative(lhs, rhs)
  if (!rel) return Boolean(options.allowEqual)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Walks an external absolute path hop-by-hop until resolution enters `canonicalRoot`,
 * returning the uncollapsed relative remainder so internal symlinks (including dangling
 * symlinks) and reserved segments inside `canonicalRoot` are still validated segment-by-segment.
 */
function resolveExternalAbsoluteIntoRoot(canonicalRoot: string, absInput: string): string {
  const parsed = path.parse(absInput)
  let current = parsed.root
  let queue = absInput
    .slice(parsed.root.length)
    .split(/[\\/]+/)
    .filter(Boolean)
  let symlinks = 0

  while (queue.length > 0) {
    if (isInside(canonicalRoot, current, { allowEqual: true })) {
      const prefixRel = path.relative(canonicalRoot, current)
      return prefixRel ? [prefixRel, ...queue].join(path.sep) : queue.join(path.sep)
    }
    const seg = queue.shift()!
    if (seg === '.') continue
    if (seg === '..') {
      current = path.dirname(current)
      continue
    }
    const next = path.join(current, seg)
    const st = safeLstat(next)
    if (!st) {
      throw Error('Path escapes allowed storage boundary')
    }
    if (st.isSymbolicLink()) {
      symlinks += 1
      if (symlinks > MAX_SYMLINK_DEPTH) {
        throw Object.assign(Error('Too many levels of symbolic links'), { code: 'ELOOP' })
      }
      const linkTarget = fs.readlinkSync(next)
      const linkParts = linkTarget.split(/[\\/]+/).filter(Boolean)
      if (path.isAbsolute(linkTarget)) {
        const linkParsed = path.parse(linkTarget)
        current = linkParsed.root
        queue = [...linkTarget.slice(linkParsed.root.length).split(/[\\/]+/).filter(Boolean), ...queue]
      } else {
        queue = [...linkParts, ...queue]
      }
      continue
    }
    try {
      current = fs.realpathSync(next)
    } catch {
      current = next
    }
  }

  if (isInside(canonicalRoot, current, { allowEqual: true })) {
    return path.relative(canonicalRoot, current)
  }
  throw Error('Path escapes allowed storage boundary')
}

/**
 * Strict canonical path resolution inside `root`:
 * rejects NUL bytes, `..` traversal segments, absolute paths outside `root`, dangling symlinks,
 * any symlinks escaping `root`, and (when `options.rejectReserved` is true) case-insensitive reserved metadata segments.
 */
export function resolveSafePath(root: string, rel?: string, options: ResolveSafePathOptions = {}): string {
  if (!root || !fs.existsSync(root)) throw Error('Target root directory does not exist')
  const canonicalRoot = fs.realpathSync(root)
  if (!rel || rel === '.' || rel === './') return canonicalRoot
  if (rel.includes('\0')) throw Error('Invalid path: contains NUL byte')

  let relativeInput = rel
  if (path.isAbsolute(rel)) {
    if (/[\\/]\.\.(?:[\\/]|$)/.test(rel)) throw Error('Path traversal (..) is forbidden')
    const absInput = path.resolve(rel)
    const fromRawRoot = path.relative(path.resolve(root), absInput)
    const rawInside =
      fromRawRoot === '' ||
      (fromRawRoot !== '..' && !fromRawRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRawRoot))
    if (rawInside) {
      relativeInput = fromRawRoot
    } else {
      const fromCanonicalRoot = path.relative(canonicalRoot, absInput)
      const canonicalInside =
        fromCanonicalRoot === '' ||
        (fromCanonicalRoot !== '..' &&
          !fromCanonicalRoot.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(fromCanonicalRoot))
      if (canonicalInside) {
        relativeInput = fromCanonicalRoot
      } else {
        relativeInput = resolveExternalAbsoluteIntoRoot(canonicalRoot, absInput)
      }
    }
    if (!relativeInput || relativeInput === '.') return canonicalRoot
  }

  const rawSegments = relativeInput.split(/[\\/]+/).filter(Boolean)
  if (rawSegments.some((seg) => seg === '..')) throw Error('Path traversal (..) is forbidden')
  const segments = rawSegments.filter((seg) => seg !== '.')
  if (!segments.length) return canonicalRoot
  if (options.rejectReserved && segments.some((seg) => RESERVED_SEGMENTS.has(seg.toLowerCase()))) {
    throw Error('Reserved metadata path is forbidden')
  }

  let current = canonicalRoot
  for (const seg of segments) {
    const next = path.join(current, seg)
    const lstat = safeLstat(next)
    if (lstat) {
      if (lstat.isSymbolicLink()) {
        let target: string
        try {
          target = fs.realpathSync(next)
        } catch {
          throw Error('Dangling symlink is forbidden inside storage boundary')
        }
        if (!isInside(canonicalRoot, target, { allowEqual: true })) {
          throw Error('Symlink target escapes allowed storage boundary')
        }
        if (options.rejectReserved && hasReservedMetadataSegment(path.relative(canonicalRoot, target))) {
          throw Error('Reserved metadata path is forbidden')
        }
        current = target
        continue
      }
    }
    if (!isInside(canonicalRoot, next, { allowEqual: true })) {
      throw Error('Path escapes allowed storage boundary')
    }
    current = next
  }
  return current
}

function assertNoLeafOrDanglingAncestorSymlink(
  resolved: string,
  messages: { leafSymlink: string; nonRegularLeaf: string; danglingAncestor: string },
): void {
  const existingLeaf = safeLstat(resolved)
  if (existingLeaf?.isSymbolicLink()) {
    throw Error(messages.leafSymlink)
  }
  if (existingLeaf && !existingLeaf.isFile()) {
    throw Error(messages.nonRegularLeaf)
  }
  let cursor = resolved
  while (true) {
    const st = safeLstat(cursor)
    if (st?.isSymbolicLink()) {
      try {
        fs.realpathSync(cursor)
      } catch {
        throw Error(messages.danglingAncestor)
      }
      if (cursor === resolved) {
        throw Error(messages.leafSymlink)
      }
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
}

/**
 * Validates and canonicalizes a `ui.screenshot` output path (`CAT2-01`):
 * - Must be a non-empty absolute `.png` file path without NUL bytes.
 * - Rejects existing symlinks and dangling symlinks along the target path.
 * - Blocks writes inside `appHome` (`APP_HOME`), `appRoot` (`applicationRoot()`, except `<appRoot>/artifacts/...` in unpackaged dev/test runs), and sensitive OS credential directories.
 */
export function assertSafeScreenshotPath(rawPath: unknown, options: SafeScreenshotPathOptions): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw Error('Screenshot path must be a non-empty .png file path')
  }
  if (rawPath.includes('\0')) {
    throw Error('Invalid screenshot path: contains NUL byte')
  }
  if (!path.isAbsolute(rawPath)) {
    throw Error('Screenshot path must be an absolute .png file path')
  }
  const resolved = path.resolve(rawPath)
  if (path.extname(resolved).toLowerCase() !== '.png') {
    throw Error('Screenshot path must end with .png')
  }
  assertNoLeafOrDanglingAncestorSymlink(resolved, {
    leafSymlink: 'Screenshot target cannot be a symbolic link',
    nonRegularLeaf: 'Screenshot target must be a regular file',
    danglingAncestor: 'Screenshot path contains a dangling symbolic link',
  })

  if (options.appHome && isInside(options.appHome, resolved, { allowEqual: true, realpath: true })) {
    throw Error('Screenshot path cannot target APP_HOME state directory')
  }
  if (options.appRoot) {
    const inDevArtifacts =
      !options.isPackaged &&
      isInside(path.join(options.appRoot, 'artifacts'), resolved, { allowEqual: false, realpath: true })
    if (!inDevArtifacts && isInside(options.appRoot, resolved, { allowEqual: true, realpath: true })) {
      throw Error('Screenshot path cannot target application root directory')
    }
  }
  const home = os.homedir()
  for (const sensitiveRel of DEFAULT_SENSITIVE_HOME_REL_PATHS) {
    const sensitiveDir = path.join(home, sensitiveRel)
    if (isInside(sensitiveDir, resolved, { allowEqual: true, realpath: true })) {
      throw Error('Screenshot path cannot target protected credential directory')
    }
  }
  return resolved
}

/**
 * Canonical destination path validator for Core-host local downloads & exports (`CAT2-01` / `R2-SEC-02`):
 * - Requires a non-empty absolute path without NUL bytes whose parent directory exists and is a directory.
 * - Rejects leaf symlinks, non-regular existing targets, and dangling symlinks along ancestors.
 * - Always protects `appHome` (`APP_HOME`) and `appRoot` (`applicationRoot()`).
 * - For non-operator principals (`!options?.isOperator`), blocks sensitive OS credential, shell startup,
 *   `LaunchAgents`, IDE config, and top-level home dotfile persistence paths.
 */
export function assertSafeLocalDestination(
  rawPath: unknown,
  options?: SafeLocalDestinationOptions,
): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || !path.isAbsolute(rawPath)) {
    throw Error('Choose an absolute Core-host download path')
  }
  const resolved = path.resolve(rawPath)
  assertNoLeafOrDanglingAncestorSymlink(resolved, {
    leafSymlink: 'Symlinks are not permitted in local file endpoints',
    nonRegularLeaf: 'Local file destination must be a regular file',
    danglingAncestor: 'Symlinks are not permitted in local file endpoints',
  })

  const parent = path.dirname(resolved)
  let canonicalParent: string
  try {
    if (!fs.existsSync(parent)) throw Error('missing')
    canonicalParent = fs.realpathSync(parent)
    if (!fs.statSync(canonicalParent).isDirectory()) throw Error('not-dir')
  } catch {
    throw Error('Download destination parent folder must exist')
  }

  const effectiveHomeDir = options?.homeDir ?? os.homedir()
  const effectiveAppHome =
    options?.appHome ??
    (process.env.AEXUS_BOT_HOME
      ? path.resolve(process.env.AEXUS_BOT_HOME)
      : path.join(effectiveHomeDir, '.aexus-bot'))
  const effectiveAppRoot = options?.appRoot ?? resolveDefaultAppRoot()

  if (effectiveAppHome && isInside(effectiveAppHome, resolved, { allowEqual: true, realpath: true })) {
    throw Error(
      options?.isOperator
        ? 'Forbidden: cannot overwrite APP_HOME or application package files'
        : 'Forbidden: APP_HOME internal credentials and state are protected',
    )
  }
  if (effectiveAppRoot && isInside(effectiveAppRoot, resolved, { allowEqual: true, realpath: true })) {
    throw Error(
      options?.isOperator
        ? 'Forbidden: cannot overwrite APP_HOME or application package files'
        : 'Forbidden: Core application source/package directory is protected',
    )
  }

  if (!options?.isOperator && effectiveHomeDir) {
    const canonicalHome = canonicalizePath(effectiveHomeDir)
    if (canonicalParent === canonicalHome && path.basename(resolved).startsWith('.')) {
      throw Error('Forbidden: OS credential and profile directories are protected')
    }
    const deniedRels = options?.extraDeniedHomeRelPaths?.length
      ? [...DEFAULT_SENSITIVE_HOME_REL_PATHS, ...options.extraDeniedHomeRelPaths]
      : DEFAULT_SENSITIVE_HOME_REL_PATHS
    for (const rel of deniedRels) {
      if (isInside(path.join(effectiveHomeDir, rel), resolved, { allowEqual: true, realpath: true })) {
        throw Error('Forbidden: OS credential and profile directories are protected')
      }
    }
  }

  return resolved
}

/**
 * Atomically opens a target file for writing without following leaf symlinks (`O_NOFOLLOW`),
 * verifying file descriptor inode/device identity against `lstatSync(targetPath)` to defeat TOCTOU swaps.
 */
export function openNoFollowWrite(
  targetPath: string,
  options?: { mode?: number; truncate?: boolean; exclusive?: boolean },
): number {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) {
    throw Error('Invalid target file path')
  }
  const preLstat = safeLstat(targetPath)
  if (preLstat?.isSymbolicLink()) {
    throw Object.assign(Error('Refusing to write through symbolic link'), { code: 'ELOOP' })
  }
  if (preLstat && !preLstat.isFile()) {
    throw Object.assign(Error('Target path is not a regular file'), { code: 'EISDIR' })
  }

  const exclusive = Boolean(options?.exclusive)
  const truncate = options?.truncate ?? !exclusive
  const openMode = options?.mode ?? 0o666
  const noFollowFlag = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (truncate ? fs.constants.O_TRUNC : 0) |
    (exclusive ? fs.constants.O_EXCL : 0) |
    noFollowFlag

  const fd = fs.openSync(targetPath, flags, openMode)
  try {
    const fdStat = fs.fstatSync(fd)
    const postLstat = fs.lstatSync(targetPath)
    if (
      postLstat.isSymbolicLink() ||
      !fdStat.isFile() ||
      fdStat.ino !== postLstat.ino ||
      fdStat.dev !== postLstat.dev
    ) {
      throw Object.assign(Error('Refusing to write through symbolic link'), { code: 'ELOOP' })
    }
    if (options?.mode !== undefined && process.platform !== 'win32') {
      fs.fchmodSync(fd, options.mode)
    }
    return fd
  } catch (err) {
    try {
      fs.closeSync(fd)
    } catch {}
    throw err
  }
}

export function writeFileNoFollowSync(
  targetPath: string,
  data: string | Uint8Array,
  mode?: number,
  options?: { exclusive?: boolean },
): void {
  const fd = openNoFollowWrite(targetPath, {
    mode,
    exclusive: options?.exclusive,
    truncate: options?.exclusive ? false : true,
  })
  try {
    const buf =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    let offset = 0
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset, offset)
    }
  } finally {
    fs.closeSync(fd)
  }
}

export async function writeFileNoFollow(
  targetPath: string,
  data: string | Uint8Array,
  mode?: number,
  options?: { exclusive?: boolean },
): Promise<void> {
  const fd = openNoFollowWrite(targetPath, {
    mode,
    exclusive: options?.exclusive,
    truncate: options?.exclusive ? false : true,
  })
  try {
    const buf =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    let offset = 0
    while (offset < buf.length) {
      const written = await new Promise<number>((resolve, reject) => {
        fs.write(fd, buf, offset, buf.length - offset, offset, (err, bytesWritten) => {
          if (err) reject(err)
          else resolve(bytesWritten)
        })
      })
      if (written <= 0) break
      offset += written
    }
  } finally {
    await new Promise<void>((resolve) => {
      fs.close(fd, () => resolve())
    })
  }
}
