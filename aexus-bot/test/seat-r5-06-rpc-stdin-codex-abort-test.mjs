// Seat 06 Round 5 Regression Suite (R5-REL-06b, R5-REL-08b):
// 1. R5-REL-06b (jsonl-rpc-client.ts): isClosed() reflects closed/non-writable/destroyed/writableEnded stdin,
//    trySendRaw() never throws, and acpMessageHandler async .then/.catch callbacks emit zero unhandledRejection
//    when child.stdin is destroyed or ended before process close completes (including sync-throwing sendRaw mocks).
// 2. R5-REL-06b (pi-client.ts): all extension_ui_request async reply paths (coreTool, Aexus Tunnel, Aexus tool permission,
//    and onNativeUI, both resolve & reject + malformed permission JSON) preserve normal delivery when open and emit
//    zero unhandledRejection when child.stdin becomes destroyed/writableEnded mid-flight before child exit.
// 3. R5-REL-08b (codex-discussion.ts): openCodexDiscussion(state, signal?) short-circuits on pre-aborted signal without
//    opening MCP or spawning Python, and aborting mid-startup (<1s, NOT 20s) terminates gateway child + grandchild tree
//    and closes the loopback MCP HTTP server cleanly.
// 4. R5-REL-08b (codex-runtime.ts): driver.close() aborts an in-flight hanging openCodexDiscussion gateway immediately
//    (<1s, well under SESSION_CLOSE_TIMEOUT_MS=5s and 20s gateway timeout) and tears down active discussion handles
//    immediately without waiting behind s.finished.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r5-06-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const isolatedHome = path.join(temp, 'app-home')
fs.mkdirSync(isolatedHome, { recursive: true })
const savedEnv = { ...process.env }
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.CODEX_HOME = path.join(temp, 'codex-home')
process.env.PI_CODING_AGENT_DIR = path.join(temp, 'native-pi')
process.env.DSH_HOME = path.join(temp, 'native-deepseek')
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true })
writeNativeProfiles(process.env, { engines: ['pi'] })
process.env.DEEPSEEK_API_KEY = 'fixture-r5-06-secret-key-987654'

const unhandledRejections = []
const uncaughtExceptions = []
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason)
}
const onUncaughtException = (error) => {
  uncaughtExceptions.push(error)
}
process.on('unhandledRejection', onUnhandledRejection)
process.on('uncaughtException', onUncaughtException)

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return !isPidAlive(pid)
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim()
      if (text.length > 0) return text
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for file: ${filePath}`)
}

function checkPortClosed(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(true)
    })
  })
}

async function waitForPortClosed(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await checkPortClosed(port)) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return checkPortClosed(port)
}

try {
  const discussionMcpRealPath = path.join(root, 'src/main/discussion-mcp.ts')
  const bundleOut = path.join(temp, 'seat-r5-06-bundle.cjs')

  await build({
    stdin: {
      contents: `
        export {
          acpMessageHandler,
          createJsonlRpcClient,
        } from './src/main/engines/jsonl-rpc-client'
        export { piClient } from './src/main/engines/pi-client'
        export { openCodexDiscussion } from './src/main/engines/codex-discussion'
        export { openCodex } from './src/main/engines/codex-runtime'
        export { hasNativeCodexSession, closeNativeCodexSession } from './src/main/codex-native'
        export { writeStore, readStoreReadOnly } from './src/main/store'
        export { __mcpRecords } from '__instrumented_discussion_mcp_tracker__'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
    plugins: [
      {
        name: 'instrument-discussion-mcp',
        setup(b) {
          b.onResolve({ filter: /^__instrumented_discussion_mcp_tracker__$/ }, () => ({
            path: 'mcp-tracker',
            namespace: 'mcp-tracker',
          }))
          b.onLoad({ filter: /.*/, namespace: 'mcp-tracker' }, () => ({
            contents: `export const __mcpRecords = []`,
            loader: 'ts',
          }))
          b.onResolve({ filter: /^\.\.\/discussion-mcp$/ }, (args) => {
            if (args.namespace === 'mcp-wrapper') return { path: discussionMcpRealPath }
            return { path: discussionMcpRealPath, namespace: 'mcp-wrapper' }
          })
          b.onLoad({ filter: /.*/, namespace: 'mcp-wrapper' }, () => ({
            contents: `
              import { openDiscussionMcp as realOpenDiscussionMcp } from '../discussion-mcp'
              import { __mcpRecords } from '__instrumented_discussion_mcp_tracker__'
              export async function openDiscussionMcp(state: any, stableCatalog = false) {
                const real = await realOpenDiscussionMcp(state, stableCatalog)
                const parsed = new URL(real.url)
                const rec = { url: real.url, port: Number(parsed.port), closeCalls: 0 }
                __mcpRecords.push(rec)
                return {
                  ...real,
                  async close() {
                    rec.closeCalls += 1
                    return real.close()
                  },
                }
              }
            `,
            resolveDir: path.join(root, 'src/main/engines'),
            loader: 'ts',
          }))
        },
      },
    ],
  })

  const mod = await import(pathToFileURL(bundleOut).href)
  const ns = mod.default ?? mod

  // ===========================================================================
  // Test 1: R5-REL-06b jsonl-rpc-client isClosed(), trySendRaw(), & acpMessageHandler stdin teardown races
  // ===========================================================================
  {
    // 1A. Unit-level synchronous race where isClosed() returns false right before sendRaw() throws
    let sendThrows = 0
    const handler = ns.acpMessageHandler({
      onPermission: async (params) => {
        if (params?.mode === 'reject') throw new Error('permission-denied-fixture-r5-06-secret-key-987654')
        if (params?.mode === 'sync-throw') throw Object.create(null)
        return { outcome: { outcome: 'selected', optionId: 'allow' } }
      },
    })
    const racingHelpers = {
      isClosed: () => false,
      redact: (s) => s.replaceAll('fixture-r5-06-secret-key-987654', '[redacted]'),
      sendRaw: () => {
        sendThrows += 1
        throw new Error('ERR_STREAM_DESTROYED')
      },
      failAll: () => {},
    }
    handler({ jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: { mode: 'resolve' } }, racingHelpers)
    handler({ jsonrpc: '2.0', id: 2, method: 'session/request_permission', params: { mode: 'reject' } }, racingHelpers)
    handler({ jsonrpc: '2.0', id: 3, method: 'session/request_permission', params: { mode: 'sync-throw' } }, racingHelpers)
    handler({ jsonrpc: '2.0', id: 4, method: 'session/unknown_request', params: {} }, racingHelpers)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(sendThrows, 4, 'Each reply attempt must invoke sendRaw once without cascading into .catch double-throw')
    assert.equal(unhandledRejections.length, 0, 'acpMessageHandler must never emit unhandledRejection when sendRaw throws')

    // 1B. Real child process where child.stdin is destroyed / ended while child stays alive (before close event)
    const acpPeerScript = path.join(temp, 'acp-stdin-race-peer.cjs')
    fs.writeFileSync(
      acpPeerScript,
      `#!${process.execPath}
process.stdin.resume()
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'session/request_permission', params: { kind: 'resolve' } }) + '\\n')
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'session/request_permission', params: { kind: 'reject' } }) + '\\n')
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    let releaseCallbacks
    const gate = new Promise((r) => {
      releaseCallbacks = r
    })
    let seenRequests = 0
    let bothArrivedResolve
    const bothArrived = new Promise((r) => {
      bothArrivedResolve = r
    })

    const rpc = ns.createJsonlRpcClient({
      label: 'AcpStdinRace',
      command: process.execPath,
      args: [acpPeerScript],
      cwd: temp,
      env: { ...process.env },
      onMessage: ns.acpMessageHandler({
        onPermission: async (params) => {
          seenRequests += 1
          if (seenRequests === 2) bothArrivedResolve()
          await gate
          if (params?.kind === 'reject') throw new Error('denied after stdin destroyed')
          return { outcome: { outcome: 'selected', optionId: 'allow' } }
        },
      }),
    })

    await bothArrived
    assert.equal(rpc.isClosed(), false, 'RPC client must be open before stdin teardown')

    // Destroy child.stdin directly while child process is still alive (closed boolean has NOT flipped via child close!)
    rpc.child.stdin.destroy()
    assert.equal(rpc.isClosed(), true, 'isClosed() must immediately reflect destroyed child.stdin')
    assert.equal(rpc.trySendRaw({ jsonrpc: '2.0', method: 'ping' }), false, 'trySendRaw() must return false on destroyed stdin')
    assert.throws(() => rpc.sendRaw({ jsonrpc: '2.0', method: 'ping' }), /closed/i)

    releaseCallbacks()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(unhandledRejections.length, 0, 'Destroyed child.stdin during acpMessageHandler must emit 0 unhandledRejection')
    assert.equal(uncaughtExceptions.length, 0)
    await rpc.close()

    // Also verify writableEnded (child.stdin.end()) before child exit
    let endedGateResolve
    const endedGate = new Promise((r) => {
      endedGateResolve = r
    })
    let endedReqArrivedResolve
    const endedReqArrived = new Promise((r) => {
      endedReqArrivedResolve = r
    })
    const rpcEnded = ns.createJsonlRpcClient({
      label: 'AcpStdinEnded',
      command: process.execPath,
      args: [acpPeerScript],
      cwd: temp,
      env: { ...process.env },
      onMessage: ns.acpMessageHandler({
        onPermission: async (params) => {
          endedReqArrivedResolve()
          await endedGate
          if (params?.kind === 'reject') throw new Error('denied after stdin end')
          return { outcome: { outcome: 'cancelled' } }
        },
      }),
    })
    await endedReqArrived
    rpcEnded.child.stdin.end()
    assert.equal(rpcEnded.isClosed(), true, 'isClosed() must immediately reflect writableEnded child.stdin')
    assert.equal(rpcEnded.trySendRaw({ ping: 1 }), false)
    endedGateResolve()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(unhandledRejections.length, 0, 'writableEnded child.stdin must emit 0 unhandledRejection')
    await rpcEnded.close()

    pass('Test 1 (R5-REL-06b): jsonl-rpc-client isClosed(), trySendRaw(), and acpMessageHandler handle stdin teardown with zero unhandled rejections')
  }

  // ===========================================================================
  // Test 2: R5-REL-06b pi-client.ts extension_ui_request replies & stdin teardown race
  // ===========================================================================
  {
    const piResponsesFile = path.join(temp, 'pi-received-responses.jsonl')
    const piPeerScript = path.join(temp, 'pi-stdin-race-peer.cjs')
    fs.writeFileSync(
      piPeerScript,
      `#!${process.execPath}
const fs = require('node:fs')
process.stdin.resume()
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8')
  let nl
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.type === 'extension_ui_response') {
      fs.appendFileSync(${JSON.stringify(piResponsesFile)}, JSON.stringify(msg) + '\\n')
      continue
    }
    if (msg.type === 'emit_open_batch') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { ok: true } }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'open_core_ok', method: 'input', title: 'Aexus discussion', placeholder: JSON.stringify({ toolCallId: 'tc_1', input: { mode: 'ok' } }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'open_core_err', method: 'input', title: 'Aexus discussion', placeholder: JSON.stringify({ toolCallId: 'tc_2', input: { mode: 'err' } }) }) + '\\n')
      continue
    }
    if (msg.type === 'emit_race_batch') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { ok: true } }) + '\\n')
      // All 4 async branches (both resolve & reject) + malformed JSON confirm
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_core_ok', method: 'input', title: 'Aexus discussion', placeholder: JSON.stringify({ toolCallId: 'tc_r1', input: { mode: 'ok' } }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_core_err', method: 'input', title: 'Aexus discussion', placeholder: JSON.stringify({ toolCallId: 'tc_r2', input: { mode: 'err' } }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_tun_ok', method: 'input', title: 'Aexus Tunnel', placeholder: JSON.stringify({ op: 'ok' }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_tun_err', method: 'input', title: 'Aexus Tunnel', placeholder: JSON.stringify({ op: 'err' }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_perm_ok', method: 'confirm', title: 'Aexus tool permission', message: JSON.stringify({ toolName: 'bash', toolCallId: 'p1', input: { ok: true } }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_perm_err', method: 'confirm', title: 'Aexus tool permission', message: JSON.stringify({ toolName: 'bash', toolCallId: 'p2', input: { ok: false } }) }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_ui_ok', method: 'select', title: 'Pick', options: ['a'] }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_ui_err', method: 'editor', title: 'Edit' }) + '\\n')
      continue
    }
    if (msg.type === 'emit_malformed_perm') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { ok: true } }) + '\\n')
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'r_perm_bad_json', method: 'confirm', title: 'Aexus tool permission', message: '{bad-json' }) + '\\n')
      }, 25)
      continue
    }
  }
})
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    process.env.PI_BIN = piPeerScript

    let holdMode = false
    let releaseRaceBatch
    const raceGate = new Promise((r) => {
      releaseRaceBatch = r
    })
    let pendingEntered = 0
    let allEightEnteredResolve
    const allEightEntered = new Promise((r) => {
      allEightEnteredResolve = r
    })
    const markEntered = () => {
      if (!holdMode) return
      pendingEntered += 1
      if (pendingEntered === 8) allEightEnteredResolve()
    }

    let capturedChild = null
    const piDir = path.join(temp, 'pi-r5-06-dir')
    const pi = ns.piClient({
      cwd: temp,
      directory: piDir,
      sigtermDelayMs: 30,
      env: { DEEPSEEK_API_KEY: 'fixture-r5-06-secret-key-987654' },
      onProcess: (ch) => {
        capturedChild = ch
      },
      discussion: {
        tool: { name: 'discussion_post', description: 'Post', inputSchema: { type: 'object' } },
        call: async (input) => {
          markEntered()
          if (holdMode) await raceGate
          if (input?.mode === 'err') throw new Error('core-tool-boom fixture-r5-06-secret-key-987654')
          return { posted: true }
        },
      },
      onTunnelCall: async (req) => {
        markEntered()
        if (holdMode) await raceGate
        if (req?.op === 'err') throw new Error('tunnel-boom fixture-r5-06-secret-key-987654')
        return { content: [{ type: 'text', text: 'tunnel-ok' }] }
      },
      onPermission: async (req) => {
        markEntered()
        if (holdMode) await raceGate
        if (!req?.input?.ok) throw new Error('perm-boom')
        return true
      },
      onNativeUI: async (msg) => {
        markEntered()
        if (holdMode) await raceGate
        if (msg.method === 'editor') throw new Error('ui-boom')
        return { value: 'a' }
      },
    })

    // First verify normal open-stdin responses & redaction work properly
    await pi.call('emit_open_batch', {})
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(piResponsesFile) && fs.readFileSync(piResponsesFile, 'utf8').trim().split('\n').length >= 2) break
      await new Promise((r) => setTimeout(r, 15))
    }
    const openLines = fs.readFileSync(piResponsesFile, 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(openLines.length, 2)
    const okReply = openLines.find((x) => x.id === 'open_core_ok')
    const errReply = openLines.find((x) => x.id === 'open_core_err')
    assert.deepEqual(JSON.parse(okReply.value), { result: { posted: true } })
    const parsedErr = JSON.parse(errReply.value)
    assert.equal(parsedErr.isError, true)
    assert.ok(parsedErr.error.includes('[redacted]') && !parsedErr.error.includes('fixture-r5-06-secret-key-987654'))

    // Now trigger malformed permission JSON + all 8 async branches while stdin gets destroyed mid-flight
    await pi.call('emit_malformed_perm', {})
    holdMode = true
    await pi.call('emit_race_batch', {})
    await allEightEntered

    assert.ok(capturedChild && capturedChild.stdin)
    capturedChild.stdin.destroy()

    // Release all 8 callbacks (4 resolving, 4 rejecting) + let the delayed malformed JSON request arrive after stdin destroy
    releaseRaceBatch()
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(
      unhandledRejections.length,
      0,
      'pi-client async reply callbacks must emit 0 unhandledRejection when child.stdin is destroyed',
    )
    assert.equal(uncaughtExceptions.length, 0)
    await pi.close()
    pass('Test 2 (R5-REL-06b): pi-client delivers redacted replies when open and emits zero unhandled rejections on stdin teardown')
  }

  // ===========================================================================
  // Test 3: R5-REL-08b openCodexDiscussion(state, signal?) pre-aborted & mid-startup abort (<1s)
  // ===========================================================================
  {
    const fakeRemote = {
      hostId: 'h_r5_06',
      host: '127.0.0.1',
      port: 22,
      user: 'tester',
      os: 'linux',
      authType: 'agent',
      directory: '/tmp/r5-06-remote',
    }

    // 3A. Pre-aborted AbortSignal short-circuits before opening MCP HTTP server or spawning Python
    const mcpBeforePreAbort = ns.__mcpRecords.length
    const preAborted = new AbortController()
    preAborted.abort(new Error('pre-aborted-discussion'))
    await assert.rejects(
      () => ns.openCodexDiscussion({ cardId: 'emp_pre_abort', nativeRemote: fakeRemote }, preAborted.signal),
      /pre-aborted-discussion/,
    )
    assert.equal(ns.__mcpRecords.length, mcpBeforePreAbort, 'Pre-aborted signal must not open MCP HTTP server')

    // 3B. Mid-startup abort against a hanging Python gateway (even ignoring SIGTERM + spawning grandchild)
    const fakePythonDir = path.join(temp, 'fake-python-hang')
    fs.mkdirSync(fakePythonDir, { recursive: true })
    const gwInfoFile = path.join(temp, 'gw-hang-info.json')
    const fakePython = path.join(fakePythonDir, 'python3')
    fs.writeFileSync(
      fakePython,
      `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const payloadRaw = process.argv[4] || ''
const decoded = payloadRaw ? JSON.parse(Buffer.from(payloadRaw, 'base64url').toString('utf8')) : {}
const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
// Deliberately ignore SIGTERM and never emit "Allocated port" to simulate a wedged SSH tunnel startup
process.on('SIGTERM', () => {})
fs.writeFileSync(${JSON.stringify(gwInfoFile)}, JSON.stringify({ pid: process.pid, grandchildPid: sleeper.pid, mcpPort: decoded.port }))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    const prevPath = process.env.PATH
    process.env.PATH = `${fakePythonDir}${path.delimiter}${prevPath}`
    try {
      const mcpBefore = ns.__mcpRecords.length
      const abortCtrl = new AbortController()
      const openPromise = ns.openCodexDiscussion(
        { cardId: 'emp_hang_gw', nativeRemote: fakeRemote },
        abortCtrl.signal,
      )

      const info = JSON.parse(await waitForFile(gwInfoFile, 5000))
      assert.equal(ns.__mcpRecords.length, mcpBefore + 1, 'openDiscussionMcp must have opened loopback server')
      const mcpRec = ns.__mcpRecords[mcpBefore]
      assert.equal(info.mcpPort, mcpRec.port)
      assert.equal(isPidAlive(info.pid), true, 'Hanging gateway child must be alive before abort')
      assert.equal(isPidAlive(info.grandchildPid), true, 'Hanging gateway grandchild must be alive before abort')
      assert.equal(await checkPortClosed(mcpRec.port), false, 'MCP loopback HTTP server must be listening before abort')

      const t0 = Date.now()
      abortCtrl.abort(new Error('mid-startup-abort-r5-06'))
      await assert.rejects(() => openPromise, /mid-startup-abort-r5-06/)
      const elapsedMs = Date.now() - t0

      assert.ok(
        elapsedMs < 1000,
        `Aborting openCodexDiscussion mid-startup must finish in <1s (took ${elapsedMs}ms, NOT 20s)`,
      )
      assert.equal(await waitForPidExit(info.pid, 1000), true, 'Gateway child PID must be terminated')
      assert.equal(await waitForPidExit(info.grandchildPid, 1000), true, 'Gateway grandchild PID must be reaped')
      assert.equal(mcpRec.closeCalls, 1, 'mcp.close() must be invoked on abort')
      assert.equal(await waitForPortClosed(mcpRec.port, 1000), true, 'MCP loopback HTTP port must be closed')
    } finally {
      process.env.PATH = prevPath
    }

    pass('Test 3 (R5-REL-08b): openCodexDiscussion honors pre-aborted & mid-startup AbortSignal in <1s and cleans up child tree + MCP server')
  }

  // ===========================================================================
  // Test 4: R5-REL-08b codex-runtime driver.close() aborts hanging discussion startup (<1s) & tears down active handle immediately
  // ===========================================================================
  {
    const fakeRemote = {
      hostId: 'h_r5_06_rt',
      host: '127.0.0.1',
      port: 22,
      user: 'tester',
      os: 'linux',
      authType: 'agent',
      directory: '/tmp/r5-06-rt-remote',
    }
    const cardId = 'emp_codex_r5_06'
    const empCwd = path.join(temp, 'emp-codex-r5-06')
    fs.mkdirSync(empCwd, { recursive: true })
    ns.writeStore({
      sessions: [
        {
          id: cardId,
          title: 'Codex R5-06',
          cwd: empCwd,
          engine: 'codex',
          createdAt: Date.now(),
          managementRole: 'employee',
        },
      ],
    })

    const rtPythonDir = path.join(temp, 'fake-python-rt')
    fs.mkdirSync(rtPythonDir, { recursive: true })
    const rtGwInfoFile = path.join(temp, 'rt-gw-info.json')
    const rtCodexBin = path.join(temp, 'rt-codex.cjs')
    const rtHoldTurnFile = path.join(temp, 'rt-codex-turn-entered.json')
    const rtReleaseTurnFile = path.join(temp, 'rt-codex-turn-release.flag')

    fs.writeFileSync(
      rtCodexBin,
      `#!${process.execPath}
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const threadId = 'thread-r5-06-rt'
rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'r5-06-fixture' } })
  if (req.method === 'config/read') return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  if (req.method === 'model/list') return send({ id: req.id, result: { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', isDefault: true }], nextCursor: null } })
  if (req.method === 'thread/start' || req.method === 'thread/resume') {
    return send({ id: req.id, result: { thread: { id: threadId, turns: [] } } })
  }
  if (req.method === 'thread/settings/update') return send({ id: req.id, result: {} })
  if (req.method === 'turn/start') {
    send({ id: req.id, result: { turn: { id: 'turn_rt_1', status: 'inProgress' } } })
    send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_rt_1' } } })
    fs.writeFileSync(${JSON.stringify(rtHoldTurnFile)}, JSON.stringify({ pid: process.pid }))
    const iv = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(rtReleaseTurnFile)})) return
      clearInterval(iv)
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_rt_1', status: 'completed' } } })
    }, 15)
  }
})
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    const rtPython = path.join(rtPythonDir, 'python3')
    fs.writeFileSync(
      rtPython,
      `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
if (process.argv[3] !== 'gateway') {
  require(${JSON.stringify(rtCodexBin)})
} else {
  const payloadRaw = process.argv[4] || ''
  const decoded = payloadRaw ? JSON.parse(Buffer.from(payloadRaw, 'base64url').toString('utf8')) : {}
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const mode = process.env.R5_06_GW_MODE || 'hang'
  fs.writeFileSync(${JSON.stringify(rtGwInfoFile)}, JSON.stringify({ pid: process.pid, grandchildPid: sleeper.pid, mcpPort: decoded.port, mode }))
  if (mode === 'allocate') {
    process.stderr.write('Allocated port 45678\\n')
    process.on('SIGTERM', () => process.exit(0))
  } else {
    // Hang forever without printing Allocated port
    process.on('SIGTERM', () => process.exit(0))
  }
  setInterval(() => {}, 1000)
}
`,
      { mode: 0o755 },
    )

    const prevPath = process.env.PATH
    process.env.PATH = `${rtPythonDir}${path.delimiter}${prevPath}`
    process.env.CODEX_BIN = rtCodexBin
    try {
      // 4A. driver.close() while openCodexDiscussion gateway is hanging mid-startup
      process.env.R5_06_GW_MODE = 'hang'
      fs.rmSync(rtGwInfoFile, { force: true })
      let stateHang
      let openHang = true
      const endedHang = []
      await ns.openCodex({
        args: { cardId, engine: 'codex', model: 'gpt-6-luna' },
        card: ns.readStoreReadOnly().sessions[0],
        kind: 'cloud-native-worker',
        engine: 'codex',
        cardId,
        sessionId: 'sess_r5_06_hang_gw',
        cwd: '/tmp/r5-06-rt-remote',
        remote: fakeRemote,
        nativeRemote: fakeRemote,
        permissionMode: 'bypassPermissions',
        host: {
          register: (_id, st) => {
            stateHang = st
          },
          isOpen: () => openHang,
          metadata: () => undefined,
          isPrivateTurn: () => false,
          emit: () => {},
          rememberMeta: () => {},
          rememberTerminalCommands: () => {},
          sessionInfo: () => ({ models: [], commands: [] }),
          dispatchQueued: () => {},
          onEnded: (id, reason) => {
            endedHang.push({ id, reason })
          },
        },
      })

      stateHang.driver.send('TRIGGER_HANGING_GATEWAY', [], 'task_hang_1')
      const gwHangInfo = JSON.parse(await waitForFile(rtGwInfoFile, 5000))
      assert.equal(isPidAlive(gwHangInfo.pid), true)
      assert.equal(isPidAlive(gwHangInfo.grandchildPid), true)
      assert.equal(await checkPortClosed(gwHangInfo.mcpPort), false)

      const t0 = Date.now()
      openHang = false
      await stateHang.driver.close()
      const closeElapsed = Date.now() - t0

      assert.ok(
        closeElapsed < 1000,
        `driver.close() during hanging gateway startup must resolve in <1s (took ${closeElapsed}ms)`,
      )
      assert.equal(await waitForPidExit(gwHangInfo.pid, 1000), true, 'Gateway child must exit on driver.close()')
      assert.equal(await waitForPidExit(gwHangInfo.grandchildPid, 1000), true, 'Gateway grandchild must exit on driver.close()')
      assert.equal(await waitForPortClosed(gwHangInfo.mcpPort, 1000), true, 'Discussion MCP port must close on driver.close()')
      assert.equal(stateHang.driver.isAlive(), false)
      assert.equal(endedHang.length, 0, 'Intentional driver.close() must not fire host.onEnded')

      // 4B. driver.close() while a turn is active with an established discussion tunnel closes gateway + MCP + native session immediately
      process.env.R5_06_GW_MODE = 'allocate'
      fs.rmSync(rtGwInfoFile, { force: true })
      fs.rmSync(rtHoldTurnFile, { force: true })
      fs.rmSync(rtReleaseTurnFile, { force: true })

      let stateActive
      let openActive = true
      await ns.openCodex({
        args: { cardId, engine: 'codex', model: 'gpt-6-luna' },
        card: ns.readStoreReadOnly().sessions[0],
        kind: 'cloud-native-worker',
        engine: 'codex',
        cardId,
        sessionId: 'sess_r5_06_active_gw',
        cwd: '/tmp/r5-06-rt-remote',
        remote: fakeRemote,
        nativeRemote: fakeRemote,
        permissionMode: 'bypassPermissions',
        host: {
          register: (_id, st) => {
            stateActive = st
          },
          isOpen: () => openActive,
          metadata: () => undefined,
          isPrivateTurn: () => false,
          emit: () => {},
          rememberMeta: () => {},
          rememberTerminalCommands: () => {},
          sessionInfo: () => ({ models: [], commands: [] }),
          dispatchQueued: () => {},
          onEnded: () => {},
        },
      })

      stateActive.driver.send('ACTIVE_TURN_HOLD', [], 'task_active_1')
      const gwActiveInfo = JSON.parse(await waitForFile(rtGwInfoFile, 5000))
      const turnActiveInfo = JSON.parse(await waitForFile(rtHoldTurnFile, 5000))
      assert.equal(isPidAlive(gwActiveInfo.pid), true)
      assert.equal(isPidAlive(turnActiveInfo.pid), true)

      const t1 = Date.now()
      openActive = false
      await stateActive.driver.close()
      const activeCloseElapsed = Date.now() - t1

      assert.ok(activeCloseElapsed < 1500, `driver.close() on active remote turn must complete quickly (took ${activeCloseElapsed}ms)`)
      assert.equal(await waitForPidExit(gwActiveInfo.pid, 1500), true)
      assert.equal(await waitForPidExit(gwActiveInfo.grandchildPid, 1500), true)
      assert.equal(await waitForPidExit(turnActiveInfo.pid, 1500), true)
      assert.equal(await waitForPortClosed(gwActiveInfo.mcpPort, 1000), true)
      assert.equal(ns.hasNativeCodexSession('sess_r5_06_active_gw'), false)
    } finally {
      process.env.PATH = prevPath
    }

    pass('Test 4 (R5-REL-08b): codex-runtime driver.close() aborts hanging discussion startup in <1s and tears down active handles cleanly')
  }

  assert.equal(unhandledRejections.length, 0, 'Suite must finish with zero unhandled rejections')
  assert.equal(uncaughtExceptions.length, 0, 'Suite must finish with zero uncaught exceptions')
  console.log(`\nALL ${checks.length} SEAT-R5-06 CHECKS PASSED`)
} finally {
  process.off('unhandledRejection', onUnhandledRejection)
  process.off('uncaughtException', onUncaughtException)
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
