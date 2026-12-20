import { applicationRoot } from './resources'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { createHash, timingSafeEqual } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { agentCredential, authenticate } from './agent-access'
import { readStoreReadOnly } from './store'
import { employeeSettings, type Store } from '../shared/types'
import { employeeInstructions } from './plugins/documents'
import { hasGlobalRole, assertManagementKind } from '../shared/management'
import { DEFAULT_APP_HOME } from '../shared/core-paths'
import { controlEndpoint } from '../../bin/platform.cjs'
import type { RemoteTarget } from '../shared/remote'
import { tunnelConfig, tunnelDirectory, python } from './tunnel'
import { childEnv } from './exec'
import { protocolLines } from './protocol-lines'
import { terminateTree } from './platform'

const MAX_REMOTE_CLI_OUTPUT_BYTES = 2 * 1024 * 1024
const resolveAppHome = (): string => process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
const resolveSocketPath = (): string =>
  process.env.AEXUS_BOT_SOCKET?.trim() || controlEndpoint(resolveAppHome())

const gateways = new Map<string, { bin: string; close: () => void; bootstrapKey: string }>()

export const remoteAgentBin = (id?: string) => (id ? gateways.get(id)?.bin : undefined)

export function closeRemoteAgentAccess(id: string) {
  gateways.get(id)?.close()
  gateways.delete(id)
}

/** Constant-time SHA-256 comparison for identity-bound remote agent gateway tokens. */
export function verifyGatewayToken(candidate: unknown, expectedToken: string): boolean {
  if (typeof candidate !== 'string' || !candidate || typeof expectedToken !== 'string' || !expectedToken) {
    return false
  }
  const candidateDigest = createHash('sha256').update(candidate).digest()
  const expectedDigest = createHash('sha256').update(expectedToken).digest()
  return candidateDigest.length === expectedDigest.length && timingSafeEqual(candidateDigest, expectedDigest)
}

/** Parse remote argv using the same CLI, with all file input supplied by the remote client. */
export function parseRemoteArguments(argv: unknown, files: unknown = {}) {
  if (!Array.isArray(argv) || argv.some((arg) => typeof arg !== 'string')) {
    return Promise.reject(Error('Invalid remote CLI arguments'))
  }
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(applicationRoot(), 'bin/agents'), ...argv, '--json'],
      {
        env: { ...childEnv(), ELECTRON_RUN_AS_NODE: '1', AEXUS_BOT_PARSE_ONLY: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const abortOverflow = (message: string) => {
      terminateTree(child, true)
      child.stdout.destroy()
      child.stderr.destroy()
      child.stdin.destroy()
      finish(() => reject(Error(message)))
    }
    const timer = setTimeout(() => {
      terminateTree(child, true)
      finish(() => reject(Error('Remote CLI parsing timed out')))
    }, 10000)
    timer.unref?.()
    child.stdout.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      outBytes += buf.length
      if (outBytes > MAX_REMOTE_CLI_OUTPUT_BYTES) {
        abortOverflow('Remote CLI stdout exceeded 2 MiB limit')
        return
      }
      outChunks.push(buf)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      errBytes += buf.length
      if (errBytes > MAX_REMOTE_CLI_OUTPUT_BYTES) {
        abortOverflow('Remote CLI stderr exceeded 2 MiB limit')
        return
      }
      errChunks.push(buf)
    })
    child.stdout.on('error', () => {})
    child.stderr.on('error', () => {})
    child.stdin.on('error', () => {})
    child.once('error', (cause) => {
      finish(() => reject(cause))
    })
    child.once('close', (code) => {
      if (settled) return
      const out = Buffer.concat(outChunks).toString('utf8')
      const error = Buffer.concat(errChunks).toString('utf8')
      finish(() => {
        try {
          const value = JSON.parse(out)
          if (code !== 0 || typeof value.cmd !== 'string') {
            throw Error(value.error || error || 'Remote CLI parsing failed')
          }
          resolve(value)
        } catch (cause) {
          reject(cause)
        }
      })
    })
    child.stdin.end(JSON.stringify(files ?? {}))
  })
}

/** A reverse tunnel terminates at an identity-bound gateway, never the operator socket. */
export async function prepareRemoteAgentAccess(employeeId: string, target: RemoteTarget) {
  const store = readStoreReadOnly()
  const card = store.sessions.find((value) => value.id === employeeId && !value.deleting)
  if (!card) throw Error('Unknown employee')
  const global = hasGlobalRole(store.access, card)
  assertManagementKind(card, global, employeeSettings(store, card).mode === 'cloud')
  const { token } = agentCredential(employeeId)
  const expectedTokenDigest = createHash('sha256').update(token).digest()
  const bootstrapKey = JSON.stringify([
    resolveAppHome(),
    resolveSocketPath(),
    expectedTokenDigest.toString('hex'),
    target,
    card.group,
    card.managementRole,
    global,
  ])
  const prior = gateways.get(employeeId)
  if (prior?.bootstrapKey === bootstrapKey) return prior.bin
  if (prior) closeRemoteAgentAccess(employeeId)

  const matchesExpectedToken = (candidate: unknown): boolean => {
    if (typeof candidate !== 'string' || !candidate) return false
    const digest = createHash('sha256').update(candidate).digest()
    return digest.length === expectedTokenDigest.length && timingSafeEqual(digest, expectedTokenDigest)
  }

  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('error', () => {})
    client.on('close', () => sockets.delete(client))
    const core = net.connect(resolveSocketPath())
    sockets.add(core)
    core.on('error', () => client.destroy())
    core.on('close', () => {
      sockets.delete(core)
      client.end()
    })
    core.pipe(client)

    const lines = protocolLines(client)
    lines.on('error', (error: Error) => {
      client.end(JSON.stringify({ ok: false, error: error.message }) + '\n')
      core.destroy()
    })
    lines.on('line', async (line: string) => {
      try {
        const request = JSON.parse(line)
        const context = authenticate(request.auth)
        if (
          context.principal.kind !== 'agent' ||
          context.principal.employeeId !== employeeId ||
          !matchesExpectedToken(request.auth)
        ) {
          throw Error('Wrong Agent gateway identity')
        }
        const parsed = request.argv ? await parseRemoteArguments(request.argv, request.files) : request
        if (!core.destroyed && core.writable) {
          core.write(JSON.stringify({ ...parsed, auth: token }) + '\n')
        }
      } catch (error) {
        client.end(JSON.stringify({ ok: false, error: (error as Error).message }) + '\n')
      }
    })
    client.on('close', () => {
      lines.close()
      core.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  let tunnel: ChildProcessWithoutNullStreams | undefined
  let forceTimer: ReturnType<typeof setTimeout> | undefined
  const close = () => {
    if (tunnel && tunnel.exitCode == null && tunnel.signalCode == null) {
      try {
        tunnel.stdin.end()
      } catch {}
      terminateTree(tunnel, false)
      const targetChild = tunnel
      forceTimer = setTimeout(() => terminateTree(targetChild, true), 1500)
      forceTimer.unref?.()
      targetChild.once('close', () => {
        if (forceTimer) clearTimeout(forceTimer)
      })
    }
    for (const socket of sockets) socket.destroy()
    server.close()
  }

  try {
    const payload = Buffer.from(
      JSON.stringify({ target: tunnelConfig(target), port: (server.address() as net.AddressInfo).port }),
    ).toString('base64url')
    tunnel = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), 'gateway', payload], {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    const port = await new Promise<number>((resolve, reject) => {
      let error = ''
      const timer = setTimeout(() => {
        close()
        reject(Error('Remote Agent API tunnel timed out'))
      }, 20000)
      timer.unref?.()
      tunnel!.once('error', (cause) => {
        clearTimeout(timer)
        reject(cause)
      })
      tunnel!.once('exit', () => {
        clearTimeout(timer)
        reject(Error(error || 'Remote API tunnel closed'))
      })
      tunnel!.stderr.on('data', (chunk) => {
        error = (error + chunk).slice(-4000)
        const match = error.match(/Allocated port (\d+)/)
        if (match) {
          clearTimeout(timer)
          resolve(Number(match[1]))
        }
      })
    })
    const paths = target.os === 'windows' ? path.win32 : path.posix
    const base = paths.join(target.directory, '.aexus-bot', 'employees', employeeId)
    const bin = paths.join(base, 'bin')
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
    const launcher =
      target.os === 'windows'
        ? `@echo off\r\npython "${paths.join(bin, 'agents.py')}" %*\r\n`
        : `#!/bin/sh\nexec python3 ${quote(paths.join(bin, 'agents.py'))} "$@"\n`
    const client = fs
      .readFileSync(path.join(tunnelDirectory(), 'agents_client.py'), 'utf8')
      .replace('__AGENTS_CONFIG__', JSON.stringify(JSON.stringify({ port, tokenFile: paths.join(base, 'token') })))
    const files = [
      { path: paths.join(base, 'token'), content: token, mode: 0o600 },
      { path: paths.join(bin, target.os === 'windows' ? 'agents.cmd' : 'agents'), content: launcher, mode: 0o700 },
      { path: paths.join(bin, 'agents.py'), content: client, mode: 0o600 },
    ]
    const guide = employeeInstructions(
      card,
      store as Store,
      paths.join(bin, target.os === 'windows' ? 'agents.cmd' : 'agents'),
    )
    await writeRemoteGuide(target, employeeId, files, guide)
    gateways.set(employeeId, { bin, close, bootstrapKey })
    tunnel.on('exit', () => {
      if (gateways.get(employeeId)?.close === close) {
        gateways.delete(employeeId)
        close()
      }
    })
    return bin
  } catch (error) {
    close()
    throw error
  }
}

type GuideFile = { path: string; content: string; mode: number }

async function writeRemoteGuide(target: RemoteTarget, employeeId: string, files: GuideFile[], guide: string) {
  const bootstrap = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), 'access-bootstrap'], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  await new Promise<void>((resolve, reject) => {
    let error = ''
    const timer = setTimeout(() => {
      terminateTree(bootstrap, true)
      reject(Error('Remote employee documentation setup timed out'))
    }, 20000)
    timer.unref?.()
    bootstrap.stderr.on('data', (value) => (error = (error + value).slice(-4000)))
    bootstrap.stdin.on('error', () => {})
    bootstrap.once('error', (cause) => {
      clearTimeout(timer)
      reject(cause)
    })
    bootstrap.once('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(Error(error || 'Remote documentation setup failed'))
    })
    bootstrap.stdin.end(JSON.stringify({ target: tunnelConfig(target), files, guide, employeeId }))
  })
}

/** Native employees use the same read-only documentation tool; no workspace handbooks are copied. */
export async function prepareRemoteEmployeeDocuments(employeeId: string, _target: RemoteTarget) {
  const store = readStoreReadOnly()
  const card = store.sessions.find((card) => card.id === employeeId && !card.deleting)
  if (!card) throw Error('Unknown employee')
  return { instructions: employeeInstructions(card, store as Store) }
}
