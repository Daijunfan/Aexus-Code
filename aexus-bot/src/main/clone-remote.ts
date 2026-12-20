import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { RemoteTarget } from '../shared/remote'
import { employeeSettings } from '../shared/types'
import {
  MAX_WORKSPACE_MEMORY_BYTES,
  WORKSPACE_MEMORY_CANDIDATES,
  redactSecrets,
} from './clone-context'
import { readStoreReadOnly } from './store'
import { remoteFiles } from './tunnel'

export type RemoteMemoryFile = { relativePath: string; content: string }
export type RemoteWorkspaceMemoryResult = {
  files: RemoteMemoryFile[]
  warnings: string[]
}

const DEFAULT_MAX_MEMORY_BYTES = MAX_WORKSPACE_MEMORY_BYTES
const MAX_SINGLE_REMOTE_MEMORY_FILE_BYTES = 512 * 1024
const CLONED_CONTEXT_ROOT = '.aexus-cloned-context'
const REMOTE_WRITE_TIMEOUT_MS = 45_000

const REMOTE_MEMORY_CANDIDATES = WORKSPACE_MEMORY_CANDIDATES

function resolveScopedRemote(remote: RemoteTarget, cwd: string, remoteBase: string): {
  target: RemoteTarget
  cwdPrefix: string
  canonicalCwd: string
} {
  const paths = remote.os === 'windows' ? path.win32 : path.posix
  const canonicalCwd = paths.resolve(cwd)
  const trimmedBase = remoteBase?.trim()
  if (trimmedBase) {
    const canonicalBase = paths.resolve(trimmedBase)
    const rel = paths.relative(canonicalBase, canonicalCwd)
    const insideBase = !paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + paths.sep)
    if (insideBase) {
      return {
        target: { ...remote, directory: canonicalBase },
        cwdPrefix: rel ? rel.split(paths.sep).join('/') : '',
        canonicalCwd,
      }
    }
  }
  return {
    target: { ...remote, directory: canonicalCwd },
    cwdPrefix: '',
    canonicalCwd,
  }
}

function normalizeRelativeFilePath(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim() || /[\0\r\n]/.test(raw)) {
    throw new Error('Invalid remote relative path')
  }
  const slashNormalized = raw.trim().replaceAll('\\', '/')
  if (slashNormalized.startsWith('/') || /^[a-z]:/i.test(slashNormalized)) {
    throw new Error('Remote context path must be relative')
  }
  const normalized = path.posix.normalize(slashNormalized).replace(/^\.\//, '')
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error('Remote context path escapes workspace')
  }
  const parts = normalized.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.aexus-bot')) {
    throw new Error('Remote context path uses a forbidden segment')
  }
  return normalized
}

function joinRemoteRelative(cwdPrefix: string, relativePath: string): string {
  return cwdPrefix ? `${cwdPrefix}/${relativePath}` : relativePath
}

function wellFormedUtf16(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  const safe = wellFormedUtf16(text)
  if (Buffer.byteLength(safe, 'utf8') <= maxBytes) return safe
  const suffix = '\n\n[Truncated to fit workspace memory budget]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  if (budget <= 0) return wellFormedUtf16(Buffer.from(safe, 'utf8').subarray(0, maxBytes).toString('utf8'))
  // Decode slice cleanly without breaking multi-byte UTF-8 sequences.
  let end = Math.min(safe.length, budget)
  while (end > 0 && Buffer.byteLength(safe.slice(0, end), 'utf8') > budget) {
    end = Math.floor(end * 0.9)
  }
  while (end < safe.length && Buffer.byteLength(safe.slice(0, end + 1), 'utf8') <= budget) {
    end += 1
  }
  if (end > 0 && end < safe.length) {
    const code = safe.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return wellFormedUtf16(safe.slice(0, end)) + suffix
}

function protectedHostPaths(remote: RemoteTarget): string[] {
  const store = readStoreReadOnly()
  const hostPort = remote.port ?? 22
  return store.sessions
    .filter((card) => {
      if (card.deleting) return false
      const cfg = employeeSettings(store, card)
      return cfg.mode === 'cloud' && cfg.remote?.host === remote.host && (cfg.remote?.port ?? 22) === hostPort
    })
    .map((card) => card.cwd)
}

function validateRollbackContextDir(raw: string): string {
  const normalized = normalizeRelativeFilePath(raw)
  if (normalized !== CLONED_CONTEXT_ROOT && !normalized.startsWith(`${CLONED_CONTEXT_ROOT}/`)) {
    throw new Error('Rollback context path must stay inside .aexus-cloned-context')
  }
  return normalized
}

function isHostTransportError(error: unknown): boolean {
  const msg = String((error as Error)?.message ?? error ?? '')
  return /(?:timeout|timed out|unreachable|refused|reset|closed|ssh|tunnel|connect|econn|ehostunreach|enetunreach|enotfound|auth|handshake|permission denied|broken pipe|disconnected)/i.test(
    msg,
  )
}

/**
 * Read bounded, non-symlink workspace memory files from a remote cloud workspace,
 * returning both the collected files and any non-fatal warnings (e.g. unreachable source host).
 */
export async function readRemoteWorkspaceMemoryWithWarnings(args: {
  connId: string
  remote: RemoteTarget
  cwd: string
  remoteBase: string
  maxTotalBytes?: number
}): Promise<RemoteWorkspaceMemoryResult> {
  const maxTotalBytes = args.maxTotalBytes ?? DEFAULT_MAX_MEMORY_BYTES
  if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) {
    return { files: [], warnings: [] }
  }
  const { target, cwdPrefix } = resolveScopedRemote(args.remote, args.cwd, args.remoteBase)
  const collected: RemoteMemoryFile[] = []
  const warnings: string[] = []
  let remainingBytes = Math.floor(maxTotalBytes)

  for (const candidate of REMOTE_MEMORY_CANDIDATES) {
    if (remainingBytes <= 0) break
    const remotePath = joinRemoteRelative(cwdPrefix, candidate)
    let info: { exists?: boolean; regular?: boolean; symlink?: boolean; directory?: boolean; bytes?: number } | undefined
    try {
      info = await remoteFiles(args.connId, target, 'copy-info', { path: remotePath, strictLinks: true })
    } catch (error) {
      const msg = String((error as Error)?.message ?? error ?? 'unknown error')
      if (isHostTransportError(error)) {
        warnings.push(`Could not reach source cloud host (${args.remote.host}) to read workspace memory: ${msg}`)
        break
      }
      if (!/(?:not found|no such file|enoent|不存在)/i.test(msg)) {
        warnings.push(`Skipped remote workspace memory file ${candidate}: ${msg}`)
      }
      continue
    }
    if (!info?.exists || !info.regular || info.symlink || info.directory) continue
    if (!info.bytes || info.bytes <= 0 || info.bytes > MAX_SINGLE_REMOTE_MEMORY_FILE_BYTES) continue
    let fileResult: { binary?: boolean; content?: string | null } | undefined
    try {
      fileResult = await remoteFiles(args.connId, target, 'read', { path: remotePath, strictLinks: true })
    } catch (error) {
      const msg = String((error as Error)?.message ?? error ?? 'unknown error')
      if (isHostTransportError(error)) {
        warnings.push(`Lost connection to source cloud host (${args.remote.host}) while reading ${candidate}: ${msg}`)
        break
      }
      warnings.push(`Could not read remote workspace memory file ${candidate}: ${msg}`)
      continue
    }
    if (!fileResult || fileResult.binary || typeof fileResult.content !== 'string' || !fileResult.content.trim()) continue
    const redacted = redactSecrets(fileResult.content)
    const bounded = truncateUtf8ToBytes(redacted, remainingBytes)
    const usedBytes = Buffer.byteLength(bounded, 'utf8')
    if (usedBytes <= 0) continue
    collected.push({ relativePath: candidate, content: bounded })
    remainingBytes -= usedBytes
  }

  return { files: collected, warnings }
}

/**
 * Read bounded, non-symlink workspace memory files from a remote cloud workspace.
 * Only fixed allowlisted instruction/memory filenames are inspected; missing or
 * symlinked files are skipped without failing the clone.
 */
export async function readRemoteWorkspaceMemory(args: {
  connId: string
  remote: RemoteTarget
  cwd: string
  remoteBase: string
  maxTotalBytes?: number
}): Promise<RemoteMemoryFile[]> {
  const { files } = await readRemoteWorkspaceMemoryWithWarnings(args)
  return files
}

/**
 * Provision `.aexus-cloned-context/...` files into a remote cloud workspace over
 * the existing Tunnel `remoteFiles` RPC with strict symlink checks and exclusive creates.
 * If binding to an existing directory that already contains `.aexus-cloned-context`,
 * writes into a unique subdirectory so pre-existing files are untouched and rollback is isolated.
 */
export async function writeRemoteClonedContext(args: {
  connId: string
  remote: RemoteTarget
  cwd: string
  remoteBase: string
  files: Array<{ relativePath: string; content: string }>
}): Promise<{ writtenPaths: string[]; contextDirRelative: string }> {
  if (!args.files.length) {
    return { writtenPaths: [], contextDirRelative: '' }
  }
  const { target, cwdPrefix } = resolveScopedRemote(args.remote, args.cwd, args.remoteBase)

  const normalizedEntries = args.files.map((entry) => {
    const clean = normalizeRelativeFilePath(entry.relativePath)
    const scoped = clean.startsWith(`${CLONED_CONTEXT_ROOT}/`) ? clean : `${CLONED_CONTEXT_ROOT}/${clean}`
    return { relativePath: scoped, content: String(entry.content ?? '') }
  })

  // Detect whether caller already scoped every file under `.aexus-cloned-context/<unique-subdir>/...`.
  const subdirs = new Set(
    normalizedEntries.map((entry) => {
      const parts = entry.relativePath.split('/')
      return parts.length >= 3 ? parts[1] : ''
    }),
  )
  const [onlySubdir] = subdirs
  let contextDirRelative =
    subdirs.size === 1 && onlySubdir ? `${CLONED_CONTEXT_ROOT}/${onlySubdir}` : CLONED_CONTEXT_ROOT

  let entriesToWrite = normalizedEntries

  // Check whether the chosen context directory already exists (e.g. binding an existing workspace).
  let existingInfo: { exists?: boolean; symlink?: boolean; directory?: boolean } | undefined
  try {
    existingInfo = await remoteFiles(args.connId, target, 'copy-info', {
      path: joinRemoteRelative(cwdPrefix, contextDirRelative),
      strictLinks: true,
    })
  } catch (error) {
    // Re-throw symlink/path confinement violations immediately.
    if (/symbolic link|软链接|超出工作目录/i.test(String((error as Error)?.message ?? error))) {
      throw error
    }
    existingInfo = undefined
  }

  if (existingInfo?.symlink) {
    throw new Error('Remote .aexus-cloned-context cannot be a symbolic link')
  }
  if (existingInfo?.exists && !existingInfo.directory) {
    throw new Error('Remote .aexus-cloned-context already exists as a file, not a directory')
  }

  if (existingInfo?.exists) {
    const uniqueSubdir = `${CLONED_CONTEXT_ROOT}/clone-${randomUUID().slice(0, 8)}`
    const previousPrefix = `${contextDirRelative}/`
    contextDirRelative = uniqueSubdir
    entriesToWrite = normalizedEntries.map((entry) => {
      const suffix = entry.relativePath.startsWith(previousPrefix)
        ? entry.relativePath.slice(previousPrefix.length)
        : entry.relativePath.slice(`${CLONED_CONTEXT_ROOT}/`.length)
      return {
        relativePath: `${uniqueSubdir}/${suffix}`,
        content: entry.content,
      }
    })
  }

  const writtenPaths: string[] = []
  try {
    for (const entry of entriesToWrite) {
      const remotePath = joinRemoteRelative(cwdPrefix, entry.relativePath)
      await remoteFiles(
        args.connId,
        target,
        'write',
        {
          path: remotePath,
          content: wellFormedUtf16(entry.content),
          create: true,
          strictLinks: true,
        },
        REMOTE_WRITE_TIMEOUT_MS,
      )
      writtenPaths.push(entry.relativePath)
    }
    return { writtenPaths, contextDirRelative }
  } catch (error) {
    if (writtenPaths.length > 0) {
      try {
        await remoteFiles(args.connId, target, 'remove-directory', {
          path: joinRemoteRelative(cwdPrefix, contextDirRelative),
          protectedPaths: protectedHostPaths(args.remote),
          allowRoot: false,
          strictLinks: true,
        })
      } catch {
        /* Best-effort cleanup of partially written context directory. */
      }
    }
    throw error
  }
}

/**
 * Cleanly roll back a failed remote clone:
 * - When `createdWorkspaceDir` is true, recursively removes the newly created remote
 *   workspace folder (even when non-empty with `.aexus-cloned-context/...`) using
 *   `remove-directory` with `allowRoot: false` and `protectedPaths`.
 * - When `createdWorkspaceDir` is false (bound existing folder), NEVER removes `cwd`;
 *   removes ONLY `contextDirRelative` inside `.aexus-cloned-context`.
 */
export async function rollbackRemoteCloneWorkspace(args: {
  connId: string
  remote: RemoteTarget
  cwd: string
  remoteBase: string
  createdWorkspaceDir: boolean
  contextDirRelative?: string
}): Promise<void> {
  const { target, cwdPrefix } = resolveScopedRemote(args.remote, args.cwd, args.remoteBase)
  const protectedPaths = protectedHostPaths(args.remote)

  if (args.createdWorkspaceDir && cwdPrefix) {
    await remoteFiles(args.connId, target, 'remove-directory', {
      path: cwdPrefix,
      protectedPaths,
      allowRoot: false,
      strictLinks: true,
    })
    return
  }

  if (!args.contextDirRelative?.trim()) return
  const safeContextDir = validateRollbackContextDir(args.contextDirRelative)
  const remoteContextPath = joinRemoteRelative(cwdPrefix, safeContextDir)
  await remoteFiles(args.connId, target, 'remove-directory', {
    path: remoteContextPath,
    protectedPaths,
    allowRoot: false,
    strictLinks: true,
  })

  if (safeContextDir !== CLONED_CONTEXT_ROOT) {
    // If we only removed a nested `.aexus-cloned-context/<subdir>`, opportunistically
    // clean up an empty parent `.aexus-cloned-context` folder without touching siblings.
    try {
      await remoteFiles(args.connId, target, 'remove-empty-directory', {
        path: joinRemoteRelative(cwdPrefix, CLONED_CONTEXT_ROOT),
        strictLinks: true,
      })
    } catch {
      /* Ignore when sibling clone context directories remain. */
    }
  }
}
