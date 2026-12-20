// Native Codex execution protocol over a private loopback WebSocket and SSH stdio.
// The model sees Codex's normal tools; no routing instructions or MCP namespace.
import { WebSocketServer } from 'ws'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { APP_HOME } from '../shared/protocol'
import { join } from 'node:path'
import { childEnv } from './exec'
import { protocolLines } from './protocol-lines'
import { terminateTree } from './platform'
import { python, tunnelDirectory, tunnelConfig } from './tunnel'
import type { RemoteTarget } from '../shared/remote'

/** The controller has a host path; execution environments retain native target paths. */
export function codexControlCwd(cwd: string, target?: RemoteTarget | null) {
  return target ? APP_HOME : cwd
}

export async function openCodexExecutor(target: RemoteTarget) {
  const token = randomUUID()
  const children = new Set<ChildProcessWithoutNullStreams>()
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }: { req: IncomingMessage }) => !req.headers.origin && req.url === '/' + token,
  })
  await once(server, 'listening')
  let lastError = ''

  server.on('connection', (socket) => {
    let child: ChildProcessWithoutNullStreams
    try {
      const payload = JSON.stringify(tunnelConfig(target)) + '\n'
      child = spawn(python(), [join(tunnelDirectory(), 'native_executor.py')], {
        env: childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
      children.add(child)
      child.stderr.on('data', (data) => {
        lastError = (lastError + data).slice(-3000)
      })
      child.on('error', (error) => {
        lastError = error.message
        children.delete(child)
        try {
          socket.close(1011, 'Working environment unavailable')
        } catch {}
      })
      child.stdin.on('error', () => {
        try {
          socket.close(1011, 'Working environment disconnected')
        } catch {}
      })
      child.stdin.write(payload)
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      try {
        socket.close(1011, 'Working environment unavailable')
      } catch {}
      return
    }

    socket.on('message', (data) => {
      if (!child.stdin.destroyed && !child.stdin.writableEnded && child.stdin.writable) {
        try {
          child.stdin.write(data.toString() + '\n')
        } catch {
          try {
            socket.close(1011, 'Working environment disconnected')
          } catch {}
        }
      }
    })

    const lines = protocolLines(child.stdout)
    lines.on('error', (err: Error) => {
      lastError = err.message
      terminateTree(child, true)
      try {
        socket.close(1011, 'Protocol line exceeded maximum length')
      } catch {}
    })
    lines.on('line', (line: string) => {
      if (socket.readyState === 1) socket.send(line)
    })

    socket.on('error', () => socket.close())
    socket.on('close', () => {
      try {
        child.stdin.end()
      } catch {}
      terminateTree(child, false)
      const timer = setTimeout(() => terminateTree(child, true), 1500)
      timer.unref?.()
      child.once('close', () => clearTimeout(timer))
    })
    child.on('close', () => {
      children.delete(child)
      lines.close()
      socket.close()
    })
  })

  const address = server.address() as { port: number }
  return {
    url: `ws://127.0.0.1:${address.port}/${token}`,
    error: () => lastError,
    connected: () => children.size > 0 && [...server.clients].some((client) => client.readyState === 1),
    async close() {
      const stopping = [...children].map((child) => {
        const done = once(child, 'close').catch(() => {})
        try {
          child.stdin.end()
        } catch {}
        const timer = setTimeout(() => terminateTree(child, false), 150)
        timer.unref?.()
        const force = setTimeout(() => terminateTree(child, true), 1500)
        force.unref?.()
        return done.finally(() => {
          clearTimeout(timer)
          clearTimeout(force)
        })
      })
      for (const client of server.clients) client.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await Promise.all(stopping)
    },
  }
}
