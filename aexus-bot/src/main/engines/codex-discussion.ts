import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { openDiscussionMcp } from '../discussion-mcp'
import { python, tunnelConfig, tunnelDirectory } from '../tunnel'
import { childEnv } from '../exec'
import { terminateTree } from '../platform'
import type { Live } from '../sessions'

export type CodexDiscussionHandle = {
  url: string
  close: () => Promise<void>
  alive: () => boolean
}

/** The native remote host receives only this random-path discussion MCP endpoint. */
export async function openCodexDiscussion(
  state: Live,
  signal?: AbortSignal,
): Promise<CodexDiscussionHandle> {
  const abortError = () =>
    signal?.reason instanceof Error
      ? signal.reason
      : Error(signal?.reason ? String(signal.reason) : 'Remote discussion tool tunnel aborted')
  if (signal?.aborted) throw abortError()
  const mcp = await openDiscussionMcp(state)
  if (signal?.aborted) {
    await mcp.close()
    throw abortError()
  }
  let closed = false
  let closing: Promise<void> | undefined
  if (!state.nativeRemote) {
    return {
      url: mcp.url,
      alive: () => !closed,
      close: () =>
        (closing ??= (async () => {
          closed = true
          await mcp.close()
        })()),
    }
  }
  let tunnel: ChildProcess | undefined
  let gatewayAlive = false
  let spawnErrored = false
  let startupAborted = false
  const close = () =>
    (closing ??= (async () => {
      closed = true
      gatewayAlive = false
      if (
        tunnel &&
        tunnel.pid !== undefined &&
        !spawnErrored &&
        tunnel.exitCode == null &&
        tunnel.signalCode == null
      ) {
        const exited = new Promise<void>((resolve) => {
          tunnel!.once('close', () => resolve())
          tunnel!.once('exit', () => resolve())
          tunnel!.once('error', () => resolve())
        })
        try {
          tunnel.stdin?.end()
        } catch {}
        terminateTree(tunnel, false)
        const timer = setTimeout(() => terminateTree(tunnel!, true), startupAborted ? 250 : 1500)
        timer.unref?.()
        try {
          await exited
        } finally {
          clearTimeout(timer)
        }
      }
      await mcp.close()
    })())

  try {
    if (signal?.aborted) {
      startupAborted = true
      throw abortError()
    }
    const url = new URL(mcp.url)
    const payload = Buffer.from(
      JSON.stringify({ target: tunnelConfig(state.nativeRemote), port: Number(url.port) }),
    ).toString('base64url')
    tunnel = spawn(python(), [path.join(tunnelDirectory(), 'agent_process.py'), 'gateway', payload], {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    gatewayAlive = true
    const markDead = () => {
      gatewayAlive = false
    }
    tunnel.once('exit', markDead)
    tunnel.once('close', markDead)
    tunnel.on('error', () => {
      spawnErrored = true
      gatewayAlive = false
    })

    const port = await new Promise<number>((resolve, reject) => {
      let output = ''
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        tunnel?.off('error', onError)
        tunnel?.off('exit', onExit)
        tunnel?.off('close', onExit)
        tunnel?.stderr?.off('data', onData)
      }
      const onAbort = () => {
        startupAborted = true
        cleanup()
        void close()
        reject(abortError())
      }
      const onError = (error: Error) => {
        cleanup()
        reject(error)
      }
      const onExit = () => {
        cleanup()
        reject(Error(output || 'Remote discussion tool tunnel closed'))
      }
      const onData = (chunk: Buffer | string) => {
        output = (output + chunk).slice(-4000)
        const match = output.match(/Allocated port (\d+)/)
        if (match) {
          cleanup()
          resolve(Number(match[1]))
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(Error('Remote discussion tool tunnel timed out'))
      }, 20000)
      timer.unref?.()
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      tunnel!.once('error', onError)
      tunnel!.once('exit', onExit)
      tunnel!.once('close', onExit)
      tunnel!.stderr!.on('data', onData)
    })
    tunnel.stderr?.resume()
    tunnel.stdout?.resume()
    if (signal?.aborted) {
      startupAborted = true
      throw abortError()
    }
    if (!gatewayAlive || closed || tunnel.exitCode != null || tunnel.signalCode != null) {
      throw Error('Remote discussion tool tunnel closed')
    }
    url.port = String(port)
    return {
      url: url.href,
      close,
      alive: () => !closed && gatewayAlive && tunnel?.exitCode == null && tunnel?.signalCode == null,
    }
  } catch (error) {
    await close()
    throw error
  }
}
