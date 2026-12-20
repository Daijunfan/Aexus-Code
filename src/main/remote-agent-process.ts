import { remoteAgentBin } from './remote-agent-access'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { tunnelConfig, tunnelDirectory, python } from './tunnel'
import { childEnv } from './exec'
import { terminateTree } from './platform'
import type { RemoteTarget } from '../shared/remote'
import type { Engine } from '../shared/types'

const DETACHED_NON_WINDOWS = process.platform !== 'win32'

/** The SSH child owns stdio; it never launches a local Coding Agent. */
export function spawnRemoteAgent(
  target: RemoteTarget,
  engine: Engine,
  args: string[],
  signal?: AbortSignal,
  employeeId?: string,
): ChildProcessWithoutNullStreams {
  const payload = Buffer.from(
    JSON.stringify({ target: tunnelConfig({ ...target, cliBin: remoteAgentBin(employeeId) }), engine, args }),
  ).toString('base64url')
  return spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), payload], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: DETACHED_NON_WINDOWS,
    windowsHide: true,
    ...(signal ? { signal } : {}),
  })
}

async function collect(child: ChildProcessWithoutNullStreams, timeout: number) {
  const output: Buffer[] = []
  const errors: Buffer[] = []
  child.stdout.on('data', (value) => output.push(value))
  child.stderr.on('data', (value) => errors.push(value))
  child.stdin.on('error', () => {})
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      terminateTree(child, false)
      killTimer = setTimeout(() => terminateTree(child, true), 1500)
      killTimer.unref?.()
      reject(new Error('远端 Coding Agent 检查超时'))
    }, timeout)
    timer.unref?.()
    child.once('error', (error) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({
        code,
        stdout: Buffer.concat(output).toString('utf8').trim(),
        stderr: Buffer.concat(errors).toString('utf8').trim(),
      })
    })
    child.stdin.end()
  })
  return result
}

export function remoteAgentCommand(target: RemoteTarget, engine: Engine, args: string[], timeout = 15000) {
  return collect(spawnRemoteAgent(target, engine, args), timeout)
}

export async function deleteRemoteClaudeSession(target: RemoteTarget, sessionId: string) {
  const payload = Buffer.from(JSON.stringify({ target: tunnelConfig(target), sessionId })).toString('base64url')
  const child = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), 'delete', payload], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: DETACHED_NON_WINDOWS,
    windowsHide: true,
  })
  const result = await collect(child, 30000)
  if (result.code !== 0) throw new Error(result.stderr || '远端 Claude 会话删除失败')
  return JSON.parse(result.stdout) as { deleted: number }
}

export async function readRemoteClaudeSession(target: RemoteTarget, sessionId: string) {
  const payload = Buffer.from(JSON.stringify({ target: tunnelConfig(target), sessionId })).toString('base64url')
  const child = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), 'read', payload], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: DETACHED_NON_WINDOWS,
    windowsHide: true,
  })
  const result = await collect(child, 30000)
  if (result.code !== 0) throw new Error(result.stderr || '远端 Claude 会话读取失败')
  return JSON.parse(result.stdout) as {
    sessionId: string
    cwd: string | null
    items: { role: 'user' | 'assistant'; text: string }[]
  }
}

export async function listRemoteClaudeSessions(target: RemoteTarget) {
  const payload = Buffer.from(JSON.stringify({ target: tunnelConfig(target) })).toString('base64url')
  const child = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), 'list', payload], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: DETACHED_NON_WINDOWS,
    windowsHide: true,
  })
  const result = await collect(child, 30000)
  if (result.code !== 0) throw new Error(result.stderr || '远端 Claude 会话列表读取失败')
  return JSON.parse(result.stdout) as {
    sessions: { id: string; cwd: string | null; preview: string; updatedAt: number }[]
  }
}

/** Exact Claude Agent SDK project directory encoding (matches @anthropic-ai/claude-agent-sdk). */
export function encodeClaudeProjectDir(cwd: string): string {
  const s = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  if (s.length <= 200) return s
  let t = 0
  for (let i = 0; i < cwd.length; i++) t = ((t << 5) - t + cwd.charCodeAt(i)) | 0
  return `${s.slice(0, 200)}-${Math.abs(t).toString(36)}`
}

async function runSeedOp<T>(
  operation: 'seed-claude' | 'delete-seeded-claude' | 'seed-codex' | 'delete-seeded-codex',
  payload: Record<string, unknown>,
  errorFallback: string,
  timeout = 30000,
): Promise<T> {
  const child = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), operation], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: DETACHED_NON_WINDOWS,
    windowsHide: true,
  })
  const output: Buffer[] = []
  const errors: Buffer[] = []
  child.stdout.on('data', (value) => output.push(value))
  child.stderr.on('data', (value) => errors.push(value))
  child.stdin.on('error', () => {})
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      terminateTree(child, false)
      killTimer = setTimeout(() => terminateTree(child, true), 1500)
      killTimer.unref?.()
      reject(new Error(`${errorFallback}（超时）`))
    }, timeout)
    timer.unref?.()
    child.once('error', (error) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({
        code,
        stdout: Buffer.concat(output).toString('utf8').trim(),
        stderr: Buffer.concat(errors).toString('utf8').trim(),
      })
    })
    child.stdin.end(JSON.stringify(payload))
  })
  if (result.code !== 0) throw new Error(result.stderr || errorFallback)
  return JSON.parse(result.stdout) as T
}

export async function seedRemoteClaudeSession(
  remote: RemoteTarget,
  cwd: string,
  sessionId: string,
  jsonlContent: string,
) {
  const encodedCwd = encodeClaudeProjectDir(cwd)
  return runSeedOp<{ seeded: boolean; sessionId: string; path: string }>(
    'seed-claude',
    { target: tunnelConfig(remote), encodedCwd, sessionId, content: jsonlContent },
    '远端 Claude 原生会话写入失败',
  )
}

export async function deleteRemoteClaudeSeed(remote: RemoteTarget, cwd: string, sessionId: string) {
  const encodedCwd = encodeClaudeProjectDir(cwd)
  return runSeedOp<{ deleted: number }>(
    'delete-seeded-claude',
    { target: tunnelConfig(remote), encodedCwd, sessionId },
    '远端 Claude 原生会话回滚失败',
  )
}

export async function seedRemoteCodexSession(
  remote: RemoteTarget,
  sessionId: string,
  relativeSessionPath: string,
  jsonlContent: string,
) {
  return runSeedOp<{ seeded: boolean; sessionId: string; path: string }>(
    'seed-codex',
    { target: tunnelConfig(remote), sessionId, relativeSessionPath, content: jsonlContent },
    '远端 Codex 原生会话写入失败',
  )
}

export async function deleteRemoteCodexSeed(remote: RemoteTarget, relativeSessionPath: string) {
  return runSeedOp<{ deleted: number }>(
    'delete-seeded-codex',
    { target: tunnelConfig(remote), relativeSessionPath },
    '远端 Codex 原生会话回滚失败',
  )
}
