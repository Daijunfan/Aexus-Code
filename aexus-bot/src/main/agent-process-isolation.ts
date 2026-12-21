import { buildRunDirectory } from './build-api'
import { applicationRoot } from './resources'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { SpawnOptionsWithoutStdio, ChildProcessWithoutNullStreams } from 'node:child_process'
import spawn from 'cross-spawn'
import { DEFAULT_APP_HOME } from '../shared/core-paths'
import { controlEndpoint } from '../../bin/platform.cjs'
import { readStoreReadOnly } from './store'
import { employeeSettings } from '../shared/types'
import { agentCredential, agentEnvironment } from './agent-access'
import { isInside } from './fs/path-guard'
import { centralizedWorkspacesRoot } from './workspaces'

const resolveAppHome = (): string => process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
const resolveSocketPath = (appHome = resolveAppHome()): string =>
  process.env.AEXUS_BOT_SOCKET?.trim() || controlEndpoint(appHome)

function canonical(value: string): string {
  const abs = path.resolve(value)
  if (fs.existsSync(abs)) return fs.realpathSync(abs)
  let ancestor = abs
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) return abs
    ancestor = parent
  }
  return path.join(fs.realpathSync(ancestor), path.relative(ancestor, abs))
}
function canonicalSocketPath(value: string): string {
  const abs = path.resolve(value)
  if (fs.existsSync(abs)) return fs.realpathSync(abs)
  const dir = path.dirname(abs)
  return fs.existsSync(dir) ? path.join(fs.realpathSync(dir), path.basename(abs)) : abs
}

const SENSITIVE_READ_DENY_REL = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.zsh_history',
  '.bash_history',
  '.lesshst',
  '.gitconfig',
  '.git-credentials',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.codex',
  '.claude',
  '.cline',
  '.config',
  path.join('.config', 'gh'),
  path.join('.config', 'gcloud'),
  'Documents',
  'Desktop',
  'Downloads',
  'Pictures',
  'Movies',
  path.join('Library', 'Keychains'),
  path.join('Library', 'Cookies'),
  path.join('Library', 'Safari'),
  path.join('Library', 'Messages'),
  path.join('Library', 'Mail'),
  path.join('Library', 'Calendars'),
  path.join('Library', 'Contacts'),
  path.join('Library', 'Application Support'),
  path.join('Library', 'Application Support', 'Google', 'Chrome'),
  path.join('Library', 'Application Support', 'Chromium'),
  path.join('Library', 'Application Support', 'Firefox'),
]

export function employeeProcessOptions(employeeId: string): { profile?: string; env: Record<string, string> } {
  const store = readStoreReadOnly()
  const card = store.sessions.find((c) => c.id === employeeId && !c.deleting)
  if (!card) throw Error('Employee no longer exists')
  const rawEnv = agentEnvironment(employeeId)
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v === 'string') env[k] = v
  }
  if (card.accessMode !== 'isolated') return { env, profile: undefined }
  const settings = employeeSettings(store, card)
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec') || settings.mode === 'cloud') {
    throw Error(
      'Strict process isolation is unavailable for this execution target; choose a separately isolated OS account or explicitly use trusted mode',
    )
  }
  const sourceRoot = canonical(applicationRoot())
  const cwdReal = canonical(card.cwd)
  if (isInside(cwdReal, sourceRoot, { allowEqual: true, realpath: true })) {
    throw Error('Strict employees cannot modify the running host source; use a separate checkout')
  }
  const centralRoot = path.resolve(centralizedWorkspacesRoot(store))
  const centralRootReal = canonical(centralRoot)
  if (cwdReal === centralRootReal || path.resolve(card.cwd) === centralRoot) {
    throw Error('Strict employees must use a dedicated workspace subdirectory')
  }
  const runtime = agentCredential(employeeId).folder
  const quote = (value: string) => JSON.stringify(value)
  for (const engine of ['codex', 'claude']) {
    const target = path.join(runtime, engine)
    fs.mkdirSync(target, { recursive: true, mode: 0o700 })
    for (const file of engine === 'codex' ? ['auth.json', 'config.toml', 'models_cache.json'] : ['.credentials.json']) {
      const source = path.join(
        (engine === 'codex' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) ||
          path.join(os.homedir(), '.' + engine),
        file,
      )
      const copy = path.join(target, file)
      if (
        fs.existsSync(source) &&
        (!fs.existsSync(copy) || !fs.readFileSync(source).equals(fs.readFileSync(copy)))
      ) {
        if (fs.existsSync(copy) && !fs.existsSync(copy + '.before-native')) {
          fs.copyFileSync(copy, copy + '.before-native')
        }
        fs.copyFileSync(source, copy)
        fs.chmodSync(copy, 0o600)
      }
    }
  }
  const appHome = resolveAppHome()
  const appHomeReal = canonical(appHome)
  const socketPath = resolveSocketPath(appHome)
  const workRoot = settings.mode === 'work' ? path.dirname(cwdReal) : undefined
  const writable =
    !card.planMode && ['acceptEdits', 'dontAsk', 'bypassPermissions'].includes(card.permissionMode ?? 'default')
  const rawHome = path.resolve(os.homedir())
  const userHome = canonical(rawHome)
  const build = env.AEXUS_WORK_BUILD_API_GRANTED === '1'
  const buildRun = canonical(buildRunDirectory())
  const deniedReadPaths = [
    path.join(rawHome, '.aexus-code'),
    canonical(path.join(userHome, '.aexus-code')),
    path.resolve(appHome),
    appHomeReal,
    centralRoot,
    centralRootReal,
    ...(workRoot ? [path.resolve(workRoot), canonical(workRoot)] : []),
    ...SENSITIVE_READ_DENY_REL.flatMap((rel) => [
      path.join(rawHome, rel),
      canonical(path.join(userHome, rel)),
    ]),
  ]
  const uniqueDeniedReadPaths = [...new Set(deniedReadPaths)]
  const readDenyClauses = uniqueDeniedReadPaths
    .map((p) => `(require-not (subpath ${quote(p)}))`)
    .join(' ')
  const cwdAncestorLiterals = new Set<string>()
  for (const leaf of [path.resolve(card.cwd), cwdReal]) {
    let cur = path.dirname(leaf)
    while (cur !== path.dirname(cur)) {
      if (uniqueDeniedReadPaths.some((denied) => cur === denied || cur.startsWith(denied + path.sep))) {
        cwdAncestorLiterals.add(cur)
      }
      cur = path.dirname(cur)
    }
  }
  const cwdAncestorMetadataRule =
    cwdAncestorLiterals.size > 0
      ? `\n(allow file-read-metadata ${[...cwdAncestorLiterals].map((p) => `(literal ${quote(p)})`).join(' ')})`
      : ''
  const runtimeReal = canonical(runtime)
  const runtimeCodexReal = canonical(path.join(runtimeReal, 'codex'))
  const runtimeClaudeReal = canonical(path.join(runtimeReal, 'claude'))
  const runtimeBinReal = canonical(path.join(runtimeReal, 'bin'))
  const runtimeTokenReal = canonical(path.join(runtimeReal, 'token'))
  const runtimeIpcReal = path.join(runtimeReal, 'ipc')
  const socketLiterals = [
    ...new Set([
      socketPath,
      canonicalSocketPath(socketPath),
      '/var/run/mDNSResponder',
      '/private/var/run/mDNSResponder',
    ]),
  ]
    .map((s) => `(remote unix-socket (path-literal ${quote(s)}))`)
    .join(' ')
  const buildReads = build ? [buildRun, canonical(path.dirname(path.dirname(env.AEXUS_CODE_ADE_CLI))), canonical(env.AEXUS_CODE_APP_ROOT)]
    .map(dir => '(allow file-read* (subpath ' + quote(dir) + '))').join('\n') : ''
  const socketClauses = `${socketLiterals} (remote unix-socket (subpath ${quote(runtimeIpcReal)}))`
  const buildSocket = build ? '(remote unix-socket (subpath ' + quote(buildRun) + '))' : ''
  const profile = `(version 1)
(deny default)
(allow file-read* (require-all ${readDenyClauses}))
${buildReads}
(allow file-read* (subpath ${quote(cwdReal)}))
(allow file-read* (subpath ${quote(runtimeReal)}))
(allow file-read* (subpath ${quote(path.join(appHomeReal, 'cli'))}))
(allow file-read-metadata (subpath ${quote(appHomeReal)}))${cwdAncestorMetadataRule}
(allow file-write* (require-all (require-any (subpath ${quote(canonical(os.tmpdir()))}) (literal "/dev/null")) (require-not (subpath ${quote(appHomeReal)})) (require-not (subpath ${quote(centralRootReal)})) ${!writable ? `(require-not (subpath ${quote(cwdReal)}))` : ''}))
${writable ? `(allow file-write* (subpath ${quote(cwdReal)}))` : ''}
(allow file-write* (subpath ${quote(runtimeCodexReal)}))
(allow file-write* (subpath ${quote(runtimeClaudeReal)}))
(deny file-write* (subpath ${quote(runtimeBinReal)}))
(deny file-write* (literal ${quote(runtimeTokenReal)}))
(deny file-write* (literal ${quote(path.join(runtime, 'token'))}))
(allow process-exec) (allow process-fork) (allow sysctl-read) (allow signal (target same-sandbox))
(allow network-outbound (remote ip) ${socketClauses} ${buildSocket})
(deny network-outbound (remote ip "localhost:*"))
`
  return {
    profile,
    env: {
      ...env,
      CODEX_HOME: runtimeCodexReal,
      CLAUDE_CONFIG_DIR: runtimeClaudeReal,
    },
  }
}

export function spawnEmployeeProcess(
  employeeId: string | undefined,
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio = {},
) {
  const access = employeeId ? employeeProcessOptions(employeeId) : undefined
  return spawn(
    access?.profile ? '/usr/bin/sandbox-exec' : command,
    access?.profile ? ['-p', access.profile, command, ...args] : args,
    {
      ...options,
      env: {
        ...options.env,
        ...access?.env,
        ...(access ? { PATH: access.env.PATH + path.delimiter + (options.env?.PATH ?? '') } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ) as ChildProcessWithoutNullStreams
}
