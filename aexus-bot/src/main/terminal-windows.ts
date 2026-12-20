import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { RemoteTarget } from '../shared/remote'
import { childEnv, resolveBinary } from './exec'
import { tunnelConfig } from './tunnel'
import { nativeWorkerEnv } from './native-worker-env'

const requireModule = createRequire(__filename)

export function buildWindowsSshInvocation(
  remote: RemoteTarget,
  baseEnv: Record<string, string> = {},
  hostPlatform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = { ...baseEnv }
  const target = tunnelConfig(remote)
  const command = resolveBinary('ssh')
  const args: string[] = [
    '-tt',
    '-o',
    target.askpass ? 'BatchMode=no' : 'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'NumberOfPasswordPrompts=1',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'ConnectTimeout=10',
  ]
  for (const [field, flag] of [
    ['port', '-p'],
    ['identity_file', '-i'],
    ['known_hosts', '-o'],
    ['ssh_config', '-F'],
    ['proxy_jump', '-J'],
  ] as const) {
    if (target[field]) {
      args.push(
        flag,
        field === 'known_hosts'
          ? 'UserKnownHostsFile="' + String(target[field]).replace(/"/g, '\\"') + '"'
          : String(target[field]),
      )
    }
  }
  if (!target.ssh_config) {
    args.push('-F', hostPlatform === 'win32' ? 'NUL' : '/dev/null')
  }
  if (target.askpass) {
    env.SSH_ASKPASS = String(target.askpass)
    env.SSH_ASKPASS_REQUIRE = 'force'
    if (!env.DISPLAY) env.DISPLAY = 'aexus-bot'
  }
  args.push('--', remote.host)
  if (remote.os === 'windows') {
    const script =
      "try { Set-Location -LiteralPath '" +
      remote.directory.replaceAll("'", "''") +
      "' -ErrorAction Stop } catch { Write-Error $_; exit 1 }"
    args.push(
      'powershell.exe -NoLogo -NoProfile -NoExit -EncodedCommand ' +
        Buffer.from(script, 'utf16le').toString('base64'),
    )
  } else {
    args.push(
      "cd -- '" +
        remote.directory.replaceAll("'", "'\\''") +
        '\' && exec "${SHELL:-/bin/bash}" -l',
    )
  }
  return { command, args, env }
}

/** A ConPTY driver exposes the same JSON-line contract as the POSIX broker. */
export function windowsTerminal(
  cwd: string,
  remote: RemoteTarget | undefined,
  cols: number,
  rows: number,
  program?: string[],
  nodeRuntime = false,
  worker = false,
): ChildProcessWithoutNullStreams {
  let pty: typeof import('node-pty')
  try {
    pty = requireModule('node-pty')
  } catch {
    throw Error(
      'Windows 交互终端需要 node-pty / ConPTY。请安装本机平台发行包或运行 npm rebuild node-pty；不会回退成无交互命令。',
    )
  }
  if (program && remote) {
    throw Error('Windows Core 的远程原生 Worker 暂不支持；不会回退到本机')
  }
  let env = {
    ...(program || worker ? nativeWorkerEnv() : childEnv()),
    TERM: 'xterm-256color',
    ...(nodeRuntime ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key]
  }
  let command = resolveBinary('powershell')
  let args = ['-NoLogo', '-NoProfile']
  if (program) {
    command = program[0]
    args = program.slice(1)
  }
  if (remote) {
    const sshSpec = buildWindowsSshInvocation(remote, env)
    command = sshSpec.command
    args = sshSpec.args
    env = sshSpec.env
  }
  const native = pty.spawn(command, args, { name: 'xterm-256color', cwd, cols, rows, env })
  const broker = new EventEmitter() as any
  broker.pid = native.pid
  broker.stdin = new PassThrough()
  broker.stdout = new PassThrough()
  broker.stderr = new PassThrough()
  let buffer = ''
  let ended = false
  native.onData((data) =>
    broker.stdout.write(JSON.stringify({ data: Buffer.from(data, 'utf8').toString('base64') }) + '\n'),
  )
  native.onExit(({ exitCode }) => {
    if (ended) return
    ended = true
    broker.stdout.write(JSON.stringify({ exitCode }) + '\n')
    broker.stdout.end()
    broker.stderr.end()
    broker.emit('close', exitCode)
  })
  broker.stdin.on('data', (data: Buffer) => {
    buffer += data.toString('utf8')
    for (;;) {
      const end = buffer.indexOf('\n')
      if (end < 0) break
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      try {
        const request = JSON.parse(line)
        if (request.op === 'input') {
          try {
            native.write(request.data)
            if (request.inputId) broker.stdout.write(JSON.stringify({ inputId: request.inputId }) + '\n')
          } catch (error) {
            if (request.inputId) {
              broker.stdout.write(
                JSON.stringify({ inputId: request.inputId, error: (error as Error).message }) + '\n',
              )
            } else {
              throw error
            }
          }
        } else if (request.op === 'resize') {
          native.resize(request.cols, request.rows)
        }
      } catch (error) {
        broker.emit('error', error)
      }
    }
  })
  broker.kill = () => {
    native.kill()
    return true
  }
  return broker as ChildProcessWithoutNullStreams
}
