import path from 'node:path'
import { isAgentBin, buildEnvKey, childEnv, STRIPPED_SECRET_ENV_PATTERNS } from './exec'

/** Non-secret engine profile directory / mode config keys needed by Graphical Worker subprocesses. */
const ALLOWED_WORKER_RUNTIME_CONFIG_KEYS = new Set<string>([
  'PI_CODING_AGENT_DIR',
  'CLINE_DIR',
  'CLINE_DATA_DIR',
  'CLINE_SESSION_BACKEND_MODE',
  'CLINE_PROVIDER',
  'CLINE_MODEL',
  'CLINE_LOG_ENABLED',
  'CLAUDE_CONFIG_DIR',
])

const STRIPPED_WORKER_CONTROLLER_KEYS = new Set<string>([
  'CLAUDECODE',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'CODEX_THREAD_ID',
])

const STRIPPED_NON_SDK_KEYS = new Set<string>([
  'CLAUDE_CODE_ENTRYPOINT',
])

/**
 * Isolated environment for script monitors, terminals, and Graphical Workers:
 * strips all Core tokens (`AGENTS_*`, `AEXUS_*`), ADE/Build host variables
 * (`AEXUS_ADE_*`, `ADE_*`), and all provider/cloud/SCM secrets.
 */
export function nativeWorkerEnv(base?: NodeJS.ProcessEnv, sdk = false, { allowBuildApi = false } = {}): NodeJS.ProcessEnv {
  const source = base?.PATH !== undefined ? base : { ...childEnv(undefined, undefined, undefined, { allowBuildApi }), ...base }
  const env: NodeJS.ProcessEnv = { ...source }

  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key]
      continue
    }
    if (allowBuildApi && (buildEnvKey(key) || key === 'AEXUS_BOT_EMPLOYEE')) continue
    if (key === 'ELECTRON_RUN_AS_NODE' || STRIPPED_WORKER_CONTROLLER_KEYS.has(key) || (!sdk && STRIPPED_NON_SDK_KEYS.has(key))) {
      delete env[key]
      continue
    }
    if (sdk && key === 'CLAUDE_CODE_ENTRYPOINT') {
      continue
    }
    if (ALLOWED_WORKER_RUNTIME_CONFIG_KEYS.has(key)) {
      continue
    }
    if (STRIPPED_SECRET_ENV_PATTERNS.some((pattern) => pattern.test(key))) {
      delete env[key]
    }
  }

  if (env.PATH) {
    env.PATH = env.PATH.split(path.delimiter)
      .filter(
        (part) => isAgentBin(part) ? allowBuildApi :
          !/(^|[/\\])\.aexus-bot([/\\]|$)|[/\\]\.aexus-bot[/\\](cli|agent-access)([/\\]|$)/i.test(
            part,
          ),
      )
      .join(path.delimiter)
  }

  return env
}
