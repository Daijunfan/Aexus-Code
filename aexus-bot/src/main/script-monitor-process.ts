import path from 'node:path'
import { spawn } from 'node:child_process'
import type { RemoteTarget } from '../shared/remote'
import { nativeWorkerEnv } from './native-worker-env'
import { tunnelConfig, tunnelDirectory, python } from './tunnel'
import { terminateTree } from './platform'

const MONITOR_SECRET_KEY_RE =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|AUTH|BEARER|COOKIE|APIKEY)S?$/i
const MONITOR_SECRET_PREFIX_RE =
  /^(?:AGENTS|AEXUS|ANTHROPIC|CLAUDE|OPENAI|GEMINI|GOOGLE_API|DEEPSEEK|CLINE|PI|KILO|OPENCODE|AWS|AZURE|GCP|GITHUB|GH|GITLAB|NOTION|SLACK|DISCORD|TELEGRAM|XAI|GROK|MOONSHOT|KIMI|DASHSCOPE|QWEN)_/i

/** Defense-in-depth scrub so user script monitors never inherit engine, cloud, or VCS secrets. */
export function sanitizeMonitorEnv(base: NodeJS.ProcessEnv = nativeWorkerEnv()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of Object.keys(env)) {
    if (MONITOR_SECRET_KEY_RE.test(key) || MONITOR_SECRET_PREFIX_RE.test(key)) {
      delete env[key]
    }
  }
  return env
}

/** Scripts use raw pipes, never an interactive terminal or a Coding Agent wrapper. */
export function spawnMonitor(program: string[], cwd: string, root: string, remote?: RemoteTarget | null) {
  const config = remote
    ? { target: tunnelConfig({ ...remote, directory: cwd }), root, program }
    : { local: true, cwd, root, program }
  const child = spawn(
    python(),
    [path.join(tunnelDirectory(), 'monitor_process.py'), Buffer.from(JSON.stringify(config)).toString('base64url')],
    {
      env: sanitizeMonitorEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    },
  )
  const done = new Promise<void>((resolve) => child.once('close', () => resolve()))
  child.stdin.on('error', () => {})
  return {
    child,
    done,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end()
      const timer = setTimeout(() => terminateTree(child, true), 4500)
      timer.unref?.()
      try {
        await done
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
