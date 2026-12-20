import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { atomicWrite } from './atomic-file'
import type { startWebServer } from './web/server'
import { startRuntimeAsync, type StopRuntime } from './runtime'
import { APP_HOME, SOCKET_PATH } from '../shared/protocol'

const runtimeFile = path.join(APP_HOME, 'web-runtime.json')
let stopRuntime: StopRuntime | undefined
let web: Awaited<ReturnType<typeof startWebServer>> | undefined
let stopping = false
let startupPromise: Promise<void> | undefined
let shutdownPromise: Promise<void> | undefined

function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise
  stopping = true
  shutdownPromise = (async () => {
    await startupPromise?.catch(() => {})
    try {
      if (web) {
        try {
          if (JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === process.pid) fs.unlinkSync(runtimeFile)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Web runtime cleanup:', error)
        }
        await web.close()
      }
    } finally {
      await stopRuntime?.()
    }
  })()
  return shutdownPromise
}

// Verify the bound HTTP route before the supervisor starts its first blocker query.
function checkLoopbackHealth(url: string) {
  return new Promise<void>((resolve, reject) => {
    http.get(url + '/api/health', { agent: false, signal: AbortSignal.timeout(3000) }, (res) => {
      res.resume()
      res.on('error', reject)
      res.on('end', () => res.statusCode === 200 ? resolve() : reject(Error('Web health check failed')))
    }).on('error', reject)
  })
}

async function main() {
  const stopFn = await startRuntimeAsync()
  if (stopping) {
    await stopFn()
    return
  }
  stopRuntime = stopFn
  console.log(`Aexus Bot CLI service: ${SOCKET_PATH}`)
  if (process.env.AEXUS_BOT_WEB === '1') {
    const { startWebServer } = await import('./web/server')
    if (stopping) return
    const startedWeb = await startWebServer({
      host: process.env.AEXUS_BOT_WEB_HOST,
      port: process.env.AEXUS_BOT_WEB_PORT === undefined ? undefined : Number(process.env.AEXUS_BOT_WEB_PORT),
      publicUrl: process.env.AEXUS_BOT_WEB_PUBLIC_URL,
      allowInsecure: process.env.AEXUS_BOT_WEB_ALLOW_INSECURE === '1',
    })
    if (stopping) {
      await startedWeb.close()
      return
    }
    web = startedWeb
    const { url, port, epoch } = web
    if (process.connected && url === `http://127.0.0.1:${port}` && !process.env.AEXUS_BOT_WEB_PUBLIC_URL) {
      await checkLoopbackHealth(url)
      if (stopping) return
    }
    const pid = process.pid
    atomicWrite(runtimeFile, JSON.stringify({ pid, port, url, epoch, startedAt: Date.now() }), { mode: 0o600 })
    if (process.connected) process.send?.({ type: 'aexus-bot:ready', url, port, pid })
    console.log(`Aexus Bot Web: ${web.url}\nAccess token: run \`agents web token\` locally on the Core host.`)
  }
}

const requestShutdown = () => {
  void shutdown().then(
    () => process.exit(0),
    (error) => {
      console.error('Core shutdown:', error)
      process.exit(1)
    },
  )
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, requestShutdown)
// Node's kill(SIGTERM) is a hard termination on Windows. A supervising parent
// can request the same orderly cleanup over its private inherited IPC channel.
if (process.send) {
  process.once('disconnect', requestShutdown)
  process.on('message', (message) => {
    if (message && typeof message === 'object' && (message as { type?: string }).type === 'aexus-bot:shutdown') {
      requestShutdown()
    }
  })
}
startupPromise = main()
void startupPromise.catch(async (error) => {
  console.error((error as Error).message)
  await shutdown()
  process.exit(1)
})
