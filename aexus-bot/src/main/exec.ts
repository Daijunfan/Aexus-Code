import { engineConfiguration } from './engines/configuration'
import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { join, dirname, basename, resolve, delimiter } from 'node:path'
import { homedir } from 'node:os'

// An app launched from Finder does not inherit the user's shell PATH, and on
// this machine the PATH entries for both CLIs are forwarding shims that need a
// full shell environment. Resolve the real executables instead of trusting
// `which`, and hand child processes a PATH that can actually run them.

const EXTRA_DIRS = [
  join(homedir(), '.npm-global', 'bin'),
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.bun', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

const NODE_DIRS = [
  join(homedir(), '.local', 'node-current', 'bin'),
  join(homedir(), '.nvm', 'current', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

/** Core identity & routing variables stripped by default from spawned children. */
export const STRIPPED_CORE_ENV_KEYS = [
  'AGENTS_WORKSPACE',
  'AGENTS_TEAM_ROOT',
  'AEXUS_BOT_PLUGIN_RPC',
  'AEXUS_BOT_TOKEN',
  'AEXUS_BOT_TOKEN_FILE',
  'AEXUS_BOT_EMPLOYEE',
  'AEXUS_BOT_SOCKET',
  'AEXUS_BOT_PORT',
  'AEXUS_BOT_URL',
  'AEXUS_BOT_ALLOW_INSECURE',
  'AEXUS_BOT_CLIENT',
] as const

/** Exact cloud, SCM, and non-engine credential keys stripped from ambient child processes. */
export const STRIPPED_SECRET_ENV_KEYS = [
  'GOOGLE_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
  'NPM_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'SLACK_TOKEN',
  'SLACK_SIGNING_SECRET',
] as const

/** Prefix/regex families for cloud, SCM, and AI provider credentials. */
export const STRIPPED_CLOUD_SCM_SECRET_PATTERNS: readonly RegExp[] = [
  /^AWS_/,
  /^AZURE_/,
  /^GEMINI_/,
  /^GOOGLE_API_KEY$/,
  /^OPENROUTER_/,
  /^GROQ_/,
  /^XAI_/,
  /^GITHUB_TOKEN$/,
  /^GH_TOKEN$/,
  /^GITLAB_TOKEN$/,
  /^GL_TOKEN$/,
  /^NPM_TOKEN$/,
  /^SLACK_/,
  /^NOTION_/,
  /^AEXUS_ADE_/i,
  /^AEXUS_CODE_/i,
  /^AEXUS_WORK_BUILD_API_GRANTED$/i,
  /^ELECTRON_RUN_AS_NODE$/i,
  /^ADE_/i,
]

/** Full secret env pattern list including Core tokens and all engine/cloud/SCM secrets. */
export const STRIPPED_SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /^AGENTS_/,
  /^AEXUS_/i,
  /^ANTHROPIC_/,
  /^CLAUDE_/,
  /^OPENAI_/,
  /^GEMINI_/,
  /^GOOGLE_API_KEY$/,
  /^DEEPSEEK_/,
  /^CLINE_/,
  /^PI_/,
  /^OPENROUTER_/,
  /^GROQ_/,
  /^XAI_/,
  /^AWS_/,
  /^AZURE_/,
  /^GITHUB_TOKEN$/,
  /^GH_TOKEN$/,
  /^GITLAB_TOKEN$/,
  /^GL_TOKEN$/,
  /^NPM_TOKEN$/,
  /^SLACK_/,
  /^NOTION_/,
  /^ADE_/i,
]

const STRIPPED_CORE_SET = new Set<string>(STRIPPED_CORE_ENV_KEYS)
const STRIPPED_SECRET_KEY_SET = new Set<string>(STRIPPED_SECRET_ENV_KEYS)

export function isCloudOrScmSecretEnvKey(name: string): boolean {
  return (
    STRIPPED_SECRET_KEY_SET.has(name) ||
    STRIPPED_CLOUD_SCM_SECRET_PATTERNS.some((pattern) => pattern.test(name))
  )
}

/** True for wrappers that delegate to another CLI rather than being the CLI. */
function isShim(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const bytes = Buffer.alloc(400)
    const count = readSync(fd, bytes, 0, bytes.length, 0)
    const head = bytes.toString('utf8', 0, count)
    return /tunnel\.py|\/Tunnel\/bin/.test(head)
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Resolve a CLI to a real executable. `override` wins when set (the escape
 * hatch for unusual installs); otherwise PATH is searched before the common
 * install locations, skipping shims.
 */
export function resolveBinary(name: string, override?: string): string {
  if (override && existsSync(override)) return override

  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...EXTRA_DIRS].filter(Boolean)
  for (const dir of dirs) {
    for (const suffix of process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']) {
      const candidate = join(dir, name + suffix)
      if (existsSync(candidate) && !isShim(candidate)) return candidate
    }
  }
  return name
}

/** A local Manager employee can reach the host CLI from any nested workspace. */
export function managerCliRoot(cwd?: string, workRoot?: string): string | undefined {
  if (cwd && !workRoot) {
    for (let folder = resolve(cwd); ; folder = dirname(folder)) {
      if (basename(folder) === 'Agents-Managers' && existsSync(join(folder, '.aexus-bot-manager'))) {
        return folder
      }
      if (dirname(folder) === folder) break
    }
  }
  return undefined
}

/** Environment for a spawned CLI, with node made available and ambient cloud/SCM secrets stripped. */
export const isAgentBin = (part: string) => /[/\\]agent-access[/\\][^/\\]+[/\\]bin$/i.test(part)
export const buildEnvKey = (key: string) => /^(AEXUS_CODE_(WINDOW|APP_ROOT|ADE_CLI|NODE_BIN)|AEXUS_WORK_BUILD_API_GRANTED|ELECTRON_RUN_AS_NODE)$/.test(key)

export function childEnv(
  cwd?: string,
  workRoot?: string,
  extra?: NodeJS.ProcessEnv,
  { allowBuildApi = false } = {},
): NodeJS.ProcessEnv {
  const rawPath = process.env.PATH ?? ''
  const parts = rawPath.split(delimiter).filter(part => part && (allowBuildApi || !isAgentBin(part)))
  const codex = engineConfiguration('codex')
  const binary = codex.path ?? codex.managedPath
  const helpers = binary ? [join(dirname(binary), '../path')].filter((dir) => existsSync(dir)) : []
  const missing = NODE_DIRS.filter((d) => existsSync(join(d, 'node')) && !parts.includes(d))
  const manager =
    managerCliRoot(cwd, workRoot) && cwd && existsSync(join(cwd, '.aexus-bot', 'bin', 'agents'))
      ? join(cwd, '.aexus-bot', 'bin')
      : undefined

  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (STRIPPED_CORE_SET.has(key) || (isCloudOrScmSecretEnvKey(key) && !(allowBuildApi && buildEnvKey(key)))) continue
    env[key] = value
  }

  const workBins: string[] = []
  if (workRoot && cwd) {
    workBins.push(join(cwd, '.aexus-bot', 'bin'))
    if (workRoot !== cwd && existsSync(join(workRoot, '.aexus-bot', 'bin'))) {
      workBins.push(join(workRoot, '.aexus-bot', 'bin'))
    }
  } else if (workRoot) {
    workBins.push(join(workRoot, '.aexus-bot', 'bin'))
  }

  const mergedPath = [
    ...workBins,
    ...(manager ? [manager] : []),
    ...helpers,
    ...missing,
    ...parts,
  ].join(delimiter)

  const result: NodeJS.ProcessEnv = {
    ...env,
    ...(workRoot && cwd ? { AGENTS_WORKSPACE: cwd } : {}),
    PATH: mergedPath,
  }

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (/^(AEXUS_CODE_|AEXUS_WORK_BUILD_API_GRANTED$|ELECTRON_RUN_AS_NODE$)/i.test(key) && !(allowBuildApi && buildEnvKey(key))) continue
      if (key === 'PATH' && value && !allowBuildApi) result.PATH = value.split(delimiter).filter(part => !isAgentBin(part)).join(delimiter)
      else if (value === undefined) delete result[key]
      else result[key] = value
    }
  }

  return result
}
