// Round 5 Seat 03 regression suite:
// - R5-REL-01: Claude steer() waits for SDK consumption/echo confirmation (no blind setImmediate),
//   retracts unpulled AsyncQueue items on turn end (no orphaned turn), recycles pulled-unconfirmed
//   steers even across multi-tick delays, never falsely marks unconsumed steered group deliveries
//   completed, and settles pendingSteeredChats cleanly on session death / turn completion.
// - R5-REL-03: Normal session:turn-end / session:error / session:interrupted preserves taskId across
//   notifySessionSchedule, publishReply, and endReplyTurn before clearing s.currentTask; subsequent
//   idle child exit within CRASH_OUTCOME_WINDOW_MS (10s) does NOT overwrite 'failed' delivery with
//   'interrupted'; synchronous slash commands (runSessionCommand === true) leave s.currentTask undefined.
// - R5-REL-06a: Outer catch on claude-runtime state.finished prevents unhandled Promise rejections
//   when createClaudeQuery / fallback prep throws and forwards normalized failure to host.onEnded.
// Runs strictly inside isolated temporary AEXUS_BOT_HOME with deterministic fixtures (0 paid calls, 0 visible windows).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { nativeFixtureEnvironment } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r5-03-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const control = path.join(temp, 'fixture-control')
const homeDir = path.join(temp, 'home')
const sharedDir = path.join(temp, 'shared')
const projectsDir = path.join(temp, 'projects')
const empWorkspacesDir = path.join(temp, 'employee-workspaces')
const workDir = path.join(temp, 'work')
for (const dir of [control, homeDir, sharedDir, projectsDir, empWorkspacesDir, workDir]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.writeFileSync(path.join(control, 'release-all'), '1')

const mockClaudeSdkPath = path.join(temp, 'mock-claude-sdk-r5-03.mjs')
fs.writeFileSync(
  mockClaudeSdkPath,
  `import { randomUUID } from 'node:crypto'

let customQueryFactory = null
export function setCustomClaudeQueryFactory(fn) {
  customQueryFactory = fn
}

const controllers = new Map()
export function getEmployeeController(empId) {
  let ctrl = controllers.get(empId)
  if (!ctrl) {
    ctrl = {
      holdWork: false,
      failWorkError: null,
      autoPumpSteerMode: 'off', // 'off' | 'confirm' | 'pull-no-confirm'
      activeGate: null,
      crashIdleFn: null,
      executedTurns: [],
      foldedSteers: [],
      throwOnNextCreate: null,
    }
    controllers.set(empId, ctrl)
  }
  return ctrl
}

export function tool(name, description, schema, handler) {
  return { name, description, schema, handler }
}
export function createSdkMcpServer({ name, tools }) {
  return { name, tools }
}
export async function forkSession() {
  return { sessionId: randomUUID() }
}
export async function deleteSession() {}

export function query(params) {
  if (customQueryFactory) {
    const custom = customQueryFactory(params)
    if (custom) return custom
  }
  const { prompt, options } = params
  const empId = options?.env?.AEXUS_BOT_EMPLOYEE ?? 'unknown'
  const ctrl = getEmployeeController(empId)
  if (ctrl.throwOnNextCreate) {
    const err = ctrl.throwOnNextCreate
    ctrl.throwOnNextCreate = null
    throw err
  }

  let closed = false
  let interrupted = false
  const sessionId = options?.resume || ('claude_sess_' + randomUUID().slice(0, 8))
  const iter = prompt[Symbol.asyncIterator]()

  const callDocTool = async (operation) => {
    const registered = options?.mcpServers?.aexus_bot?.tools?.find((t) => t.name === 'aexus_bot_documentation')
    if (!registered) return
    await registered.handler({ operation }, { requestId: 'init-' + operation + '-' + randomUUID(), signal: new AbortController().signal })
  }

  const gen = (async function* () {
    yield { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-4-6', slash_commands: [] }
    while (!closed) {
      let nextPromise
      if (ctrl.crashIdleFn === 'armed') {
        // Wait either for next prompt item OR an externally triggered idle crash
        let rejectIdle
        ctrl.triggerIdleCrash = (msg = 'Idle Claude subprocess exited unexpectedly') => {
          rejectIdle?.(new Error(msg))
        }
        nextPromise = Promise.race([
          iter.next(),
          new Promise((_, rej) => {
            rejectIdle = rej
          }),
        ])
      } else {
        nextPromise = iter.next()
      }
      const next = await nextPromise
      ctrl.triggerIdleCrash = null
      if (next.done || closed) return
      interrupted = false

      const input = next.value
      const uuid = input.uuid
      const text =
        typeof input.message?.content === 'string'
          ? input.message.content
          : (input.message?.content ?? [])
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('')
      const isInit = text.includes('[Aexus initialization]')
      const isAck = /^\\[Aexus (group|channel) acknowledgment\\]\\n/.test(text)

      if (isInit) {
        await callDocTool('identity')
        await callDocTool('index')
        yield {
          type: 'stream_event',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          event: { type: 'message_start', message: { id: randomUUID(), role: 'assistant', content: [] } },
        }
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          message: { content: [{ type: 'text', text: 'OK' }] },
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          errors: [],
          session_id: sessionId,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          usage: { input_tokens: 1, output_tokens: 1 },
          total_cost_usd: 0,
        }
        continue
      }

      if (isAck) {
        yield {
          type: 'stream_event',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          event: { type: 'message_start', message: { id: randomUUID(), role: 'assistant', content: [] } },
        }
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          message: { content: [{ type: 'text', text: 'ACK_DONE' }] },
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          errors: [],
          session_id: sessionId,
          ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {}),
          usage: { input_tokens: 1, output_tokens: 1 },
          total_cost_usd: 0,
        }
        continue
      }

      // Real work turn
      const consumedUuids = uuid ? [uuid] : []
      ctrl.executedTurns.push({ text, uuid, at: Date.now() })
      yield {
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: null,
        ...(uuid ? { user_message_uuid: uuid, user_message_uuids: [...consumedUuids] } : {}),
        event: { type: 'message_start', message: { id: randomUUID(), role: 'assistant', content: [] } },
      }

      if (ctrl.holdWork && !interrupted && !closed) {
        let releaseGate
        const gatePromise = new Promise((r) => {
          releaseGate = r
        })
        const echoedSteerFrames = []
        let wakeLoop
        let pumping = true

        if (ctrl.autoPumpSteerMode === 'confirm' || ctrl.autoPumpSteerMode === 'pull-no-confirm') {
          const mode = ctrl.autoPumpSteerMode
          ;(async () => {
            while (pumping && !closed && !interrupted) {
              const raced = await Promise.race([
                gatePromise.then(() => ({ kind: 'gate' })),
                iter.next().then((res) => ({ kind: 'item', res })),
              ])
              if (raced.kind === 'gate' || closed) break
              if (raced.res.done) break
              const steered = raced.res.value
              const sText = typeof steered.message?.content === 'string' ? steered.message.content : ''
              if (mode === 'confirm') {
                ctrl.foldedSteers.push({ text: sText, uuid: steered.uuid })
                if (steered.uuid) consumedUuids.push(steered.uuid)
                echoedSteerFrames.push({
                  type: 'assistant',
                  uuid: randomUUID(),
                  session_id: sessionId,
                  parent_tool_use_id: null,
                  user_message_uuid: steered.uuid,
                  user_message_uuids: [...consumedUuids],
                  message: { content: [{ type: 'text', text: 'Folded steer: ' + sText }] },
                })
                wakeLoop?.()
              } else {
                // 'pull-no-confirm': pulled from AsyncQueue (like streamInput writing to stdin)
                // right before CLI emits Turn 1 result without folding!
              }
            }
          })()
        }

        ctrl.activeGate = {
          text,
          release: () => {
            pumping = false
            ctrl.activeGate = null
            releaseGate?.()
            wakeLoop?.()
          },
        }

        while (ctrl.activeGate && !interrupted && !closed) {
          if (echoedSteerFrames.length > 0) {
            yield echoedSteerFrames.shift()
            continue
          }
          await new Promise((r) => {
            wakeLoop = r
          })
          wakeLoop = null
        }
        while (echoedSteerFrames.length > 0) {
          yield echoedSteerFrames.shift()
        }
      }

      if (closed) return
      const errMsg = interrupted ? 'Interrupted' : ctrl.failWorkError
      if (!errMsg) {
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(consumedUuids.length
            ? { user_message_uuid: consumedUuids[consumedUuids.length - 1], user_message_uuids: [...consumedUuids] }
            : {}),
          message: { content: [{ type: 'text', text: 'REPLY_FOR:' + text.slice(-80) }] },
        }
      }
      yield {
        type: 'result',
        subtype: errMsg ? 'error_during_execution' : 'success',
        is_error: Boolean(errMsg),
        errors: errMsg ? [errMsg] : [],
        session_id: sessionId,
        ...(consumedUuids.length
          ? { user_message_uuid: consumedUuids[consumedUuids.length - 1], user_message_uuids: [...consumedUuids] }
          : {}),
        usage: { input_tokens: 2, output_tokens: 3 },
        total_cost_usd: 0,
      }
    }
  })()

  return Object.assign(gen, {
    supportedCommands: async () => [],
    supportedModels: async () => [
      {
        value: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        supportsFastMode: false,
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high'],
      },
    ],
    close: () => {
      closed = true
      ctrl.activeGate?.release()
    },
    interrupt: async () => {
      interrupted = true
      ctrl.activeGate?.release()
    },
    setModel: async () => {},
    setPermissionMode: async () => {},
    setMaxThinkingTokens: async () => {},
    applyFlagSettings: async () => {},
    mcpServerStatus: async () => [],
    accountInfo: async () => ({ subscriptionType: 'fixture' }),
    stopTask: async () => {},
  })
}
`,
)

const fixtureClaudeBin = path.join(temp, 'fixture-claude-bin')
fs.writeFileSync(fixtureClaudeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
const fixtureCodex = path.join(root, 'test', 'fixtures', 'bots-craft-codex.cjs')

Object.assign(process.env, nativeFixtureEnvironment(process.env), {
  AEXUS_BOT_HIDDEN: '1',
  AEXUS_BOT_HEADLESS: '1',
  AEXUS_BOT_CHROME_RELAY_PORT: '0',
  AEXUS_BOT_HOME: homeDir,
  AEXUS_BOT_SHARED_DIR: sharedDir,
  AEXUS_BOT_PROJECTS: projectsDir,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspacesDir,
  AEXUS_BOT_WORKSPACES: workDir,
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(root, 'build', 'plugins'),
  AEXUS_BOT_TEST_BOTS_URL: 'http://127.0.0.1:1',
  AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: '1',
  CLAUDE_BIN: fixtureClaudeBin,
  CODEX_BIN: fixtureCodex,
  CODEX_HOME: path.join(temp, 'codex'),
  AC_INIT_FIXTURE: control,
  CLAUDE_CONFIG_DIR: path.join(temp, 'claude'),
  CLINE_DATA_DIR: path.join(temp, 'native-cline', 'data'),
  PI_CODING_AGENT_DIR: path.join(temp, 'native-pi'),
  DSH_HOME: path.join(temp, 'native-deepseek'),
})

const harnessSrc = path.join(temp, 'seat-r5-03-harness.ts')
const harnessBundle = path.join(temp, 'seat-r5-03-harness.cjs')
fs.writeFileSync(
  harnessSrc,
  `
export { startRuntime } from ${JSON.stringify(path.join(root, 'src/main/runtime.ts'))}
export { handleRequest } from ${JSON.stringify(path.join(root, 'src/main/server.ts'))}
export { onCoreEvent } from ${JSON.stringify(path.join(root, 'src/main/core-events.ts'))}
export { operatorContext, delegationFor, withCaller } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export { patchSession, readStoreReadOnly, writeStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export { openClaude } from ${JSON.stringify(path.join(root, 'src/main/engines/claude-runtime.ts'))}
export {
  evictEndedSession,
  findLiveByCardId,
  getLive,
  sessionInfo,
  sessionSnapshot,
  startSession,
  steerChatMessage,
} from ${JSON.stringify(path.join(root, 'src/main/sessions.ts'))}
`,
)

let stopRuntime
let unsubscribeEvents
const unhandledRejections = []
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason)
}
process.on('unhandledRejection', onUnhandledRejection)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (check, label, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(25)
  }
  throw new Error(`Timeout waiting for: ${label}`)
}

try {
  await build({
    entryPoints: [harnessSrc],
    outfile: harnessBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    plugins: [
      {
        name: 'mock-claude-sdk-r5-03',
        setup(b) {
          b.onLoad({ filter: /src\/main\/engines\/claude-sdk\.ts$/ }, () => ({
            contents: `export function claudeSdkPath(){return ${JSON.stringify(mockClaudeSdkPath)}}
export function exposeClaudeSdk(){}
export async function loadClaudeSdk(){return import(${JSON.stringify(pathToFileURL(mockClaudeSdkPath).href)})}`,
            loader: 'ts',
          }))
        },
      },
    ],
    logLevel: 'silent',
  })

  const require = createRequire(import.meta.url)
  const core = require(harnessBundle)
  const sdkMock = await import(pathToFileURL(mockClaudeSdkPath).href)

  const emittedEvents = []
  unsubscribeEvents = core.onCoreEvent((ev) => {
    emittedEvents.push(ev)
  })
  stopRuntime = core.startRuntime()
  await sleep(150)

  const opCall = async (cmd, args = {}) =>
    core.handleRequest({ id: `req-${Date.now()}-${Math.random()}`, cmd, args }, core.operatorContext())

  const createReadyClaudeEmployee = async (title, managementRole = 'employee') => {
    const card = await opCall('card.create', {
      title,
      managementRole,
      engine: 'claude',
      model: 'claude-sonnet-4-6',
      thinking: false,
      permissionMode: 'bypassPermissions',
    })
    await until(async () => {
      const st = (await opCall('session.status', { employee: card.id }))[0]
      if (st?.initialization?.status === 'failed') throw new Error(st.initialization.error)
      return st?.initialization?.status === 'ready' ? st : null
    }, `ready:${title}`)
    return card
  }

  // =========================================================================
  // TEST 1 (R5-REL-01): Claude steer() confirmation, unpulled removal & group delivery safety
  // =========================================================================
  {
    // 1a: Direct unit check on openClaude: steer() called 40ms BEFORE result (well past setImmediate!)
    //     when iterator does NOT pull steerItem -> rejects steer(), removes item from s.input, 0 orphan turns!
    const empUnit = await createReadyClaudeEmployee('ClaudeSteerUnit')
    const ctrlUnit = sdkMock.getEmployeeController(empUnit.id)
    ctrlUnit.holdWork = true
    ctrlUnit.autoPumpSteerMode = 'off' // Iterator stays mid-turn without pulling s.input

    const openedUnit = await core.startSession({ cardId: empUnit.id })
    await opCall('session.send', { id: openedUnit.sessionId, text: 'UNIT_PRIMARY_TURN' })
    await until(() => ctrlUnit.activeGate, 'UNIT_PRIMARY_TURN held in mock Claude')

    const liveUnit = core.getLive(openedUnit.sessionId)
    assert.ok(liveUnit?.running, 'Expected liveUnit running')

    let steerSettledEarly = false
    const unpulledSteerPromise = liveUnit.driver.steer('UNPULLED_STEER_PAST_SETIMMEDIATE').then(
      () => {
        steerSettledEarly = true
      },
      (err) => err,
    )

    // Wait 45ms (dozens of setImmediate / macrotask ticks!) while active turn is STILL running
    await sleep(45)
    assert.equal(
      steerSettledEarly,
      false,
      'Claude driver.steer() MUST NOT resolve from a blind setImmediate before SDK pulls/confirms steerItem',
    )

    // Now finish Turn 1 WITHOUT pulling UNPULLED_STEER_PAST_SETIMMEDIATE!
    ctrlUnit.holdWork = false
    ctrlUnit.activeGate.release()

    const steerErr = await unpulledSteerPromise
    assert.ok(steerErr instanceof Error, 'Unconsumed steer must reject when active turn ends')
    assert.match(steerErr.message, /Turn ended before steered message could be injected|没有运行中的 Claude 回合/)

    await until(() => !liveUnit.running, 'liveUnit idle after Turn 1')
    // Wait extra 50ms to prove NO orphaned turn was pulled from s.input!
    await sleep(50)
    assert.equal(liveUnit.running, false, 'Session must remain idle with zero orphaned background turn')
    assert.equal(
      ctrlUnit.executedTurns.some((t) => t.text.includes('UNPULLED_STEER_PAST_SETIMMEDIATE')),
      false,
      'Unpulled steerItem MUST be removed from s.input AsyncQueue and never execute as an orphaned turn',
    )

    // 1b: End-to-end group chat.steer & chat.send(mode:'steer') racing Turn 1 result (both unpulled & pulled-unconfirmed)
    const empGroup = await createReadyClaudeEmployee('ClaudeGroupSteer')
    const ctrlGroup = sdkMock.getEmployeeController(empGroup.id)
    const group = await opCall('chat.create', { name: 'R5-03 Claude Steer Group', members: [empGroup.id] })

    ctrlGroup.holdWork = true
    ctrlGroup.autoPumpSteerMode = 'off' // Unpulled before result
    const m1 = await opCall('chat.send', {
      id: group.id,
      text: 'GROUP_TURN_1_PRIMARY',
      mentions: [empGroup.id],
      clientMessageId: 'r5-03-g-m1',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m1.id)?.deliveries?.[0]?.status === 'running' && ctrlGroup.activeGate
    }, 'm1 running and held')

    const m2 = await opCall('chat.send', {
      id: group.id,
      text: 'GROUP_TURN_2_QUEUED_STEER',
      mentions: [empGroup.id],
      clientMessageId: 'r5-03-g-m2',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m2.id)?.deliveries?.[0]?.status === 'queued'
    }, 'm2 queued')

    // Keep Turn 2 held once it starts so we can inspect m2's exact status right when Turn 1 ends!
    let turn1EndedSeen = false
    const steerRpcPromise = opCall('chat.steer', { id: group.id, messageId: m2.id })
    await sleep(40) // Past setImmediate while steerChatMessage awaits driver.steer()!
    const liveGroup = core.findLiveByCardId(empGroup.id)?.session
    assert.equal(liveGroup?.pendingSteeredChats?.length, 1, 'm2 must be tracked in pendingSteeredChats while awaiting steer()')

    // Release Turn 1 (Turn 2 will stay held because ctrlGroup.holdWork is still true!)
    ctrlGroup.activeGate.release()
    const steerRpcResult = await steerRpcPromise
    turn1EndedSeen = true
    assert.ok(turn1EndedSeen)
    assert.deepEqual(steerRpcResult.steeredEmployeeIds, [], 'Unconsumed Claude steer MUST NOT report steeredEmployeeIds')
    assert.deepEqual(steerRpcResult.skippedEmployeeIds, [empGroup.id])

    // Right now Turn 1 completed and Turn 2 (dispatched from queue) is held mid-turn -> m2 MUST NOT have been falsely marked completed by Turn 1!
    const histAfterT1 = await opCall('chat.history', { id: group.id, limit: 20 })
    const d1AfterT1 = histAfterT1.messages.find((m) => m.id === m1.id)?.deliveries?.[0]
    const d2AfterT1 = histAfterT1.messages.find((m) => m.id === m2.id)?.deliveries?.[0]
    assert.equal(d1AfterT1?.status, 'completed', 'Primary m1 completed')
    assert.notEqual(d2AfterT1?.status, 'completed', 'Unconsumed steered m2 MUST NOT be falsely marked completed when Turn 1 ends')
    assert.equal(d2AfterT1?.steeredAt, undefined, 'Rejected steer must not stamp steeredAt')

    // Release Turn 2 so m2 genuinely runs and completes!
    await until(() => ctrlGroup.activeGate, 'm2 dispatched as real Turn 2')
    ctrlGroup.holdWork = false
    ctrlGroup.activeGate.release()
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m2.id)?.deliveries?.[0]?.status === 'completed'
    }, 'm2 completes legitimately as Turn 2')
    assert.equal(
      ctrlGroup.executedTurns.filter((t) => t.text.includes('GROUP_TURN_2_QUEUED_STEER')).length,
      1,
      'm2 must execute exactly once (as Turn 2, zero orphaned duplicate)',
    )

    // 1c: Confirmed Claude steer (autoPumpSteerMode = 'confirm' echoes user_message_uuid) resolves & completes in same turn!
    ctrlGroup.holdWork = true
    ctrlGroup.autoPumpSteerMode = 'confirm'
    const m3 = await opCall('chat.send', {
      id: group.id,
      text: 'GROUP_TURN_3_CONFIRMED_HOST',
      mentions: [empGroup.id],
      clientMessageId: 'r5-03-g-m3',
    })
    await until(() => ctrlGroup.activeGate?.text.includes('GROUP_TURN_3_CONFIRMED_HOST'), 'm3 active')

    const m4Steered = await opCall('chat.send', {
      id: group.id,
      text: 'GROUP_TURN_4_CONFIRMED_STEER',
      mode: 'steer',
      mentions: [empGroup.id],
      clientMessageId: 'r5-03-g-m4',
    })
    assert.equal(m4Steered.deliveries[0].status, 'running', 'Confirmed steer resolves and marks delivery running')
    assert.ok(m4Steered.deliveries[0].steeredAt > 0, 'Confirmed steer stamps steeredAt')
    assert.ok(
      ctrlGroup.foldedSteers.some((s) => s.text.includes('GROUP_TURN_4_CONFIRMED_STEER')),
      'Mock Claude confirmed & folded m4 into Turn 3',
    )

    ctrlGroup.holdWork = false
    ctrlGroup.autoPumpSteerMode = 'off'
    ctrlGroup.activeGate.release()
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 30 })
      const d3 = h.messages.find((m) => m.id === m3.id)?.deliveries?.[0]
      const d4 = h.messages.find((m) => m.id === m4Steered.id)?.deliveries?.[0]
      return d3?.status === 'completed' && d4?.status === 'completed'
    }, 'Both m3 and confirmed steered m4 complete together')

    // 1d: Session unexpected end while steerChatMessage awaits driver.steer() settles pendingSteeredChats to interrupted
    ctrlGroup.holdWork = true
    const m5 = await opCall('chat.send', {
      id: group.id,
      text: 'GROUP_TURN_5_SESSION_END_DURING_STEER',
      mentions: [empGroup.id],
      clientMessageId: 'r5-03-g-m5',
    })
    await until(() => ctrlGroup.activeGate?.text.includes('GROUP_TURN_5_SESSION_END_DURING_STEER'), 'm5 active')

    const m6 = await opCall('chat.send', {
      id: group.id,
      text: 'GROUP_TURN_6_INFLIGHT_STEER_ON_CRASH',
      mentions: [empGroup.id],
      clientMessageId: 'r5-03-g-m6',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 30 })
      return h.messages.find((m) => m.id === m6.id)?.deliveries?.[0]?.status === 'queued'
    }, 'm6 queued')

    const foundBeforeCrash = core.findLiveByCardId(empGroup.id)
    assert.ok(foundBeforeCrash)
    const inflightSteerOnCrash = opCall('chat.steer', { id: group.id, messageId: m6.id })
    await sleep(30)
    assert.equal(foundBeforeCrash.session.pendingSteeredChats?.length, 1)

    // Simulate unexpected session death while steerChatMessage is awaiting driver.steer()
    ctrlGroup.holdWork = false
    core.evictEndedSession(foundBeforeCrash.id, 'Simulated crash while awaiting steer confirmation')
    const crashSteerRes = await inflightSteerOnCrash
    assert.deepEqual(crashSteerRes.steeredEmployeeIds, [])

    const histCrash = await opCall('chat.history', { id: group.id, limit: 30 })
    const d5Crash = histCrash.messages.find((m) => m.id === m5.id)?.deliveries?.[0]
    const d6Crash = histCrash.messages.find((m) => m.id === m6.id)?.deliveries?.[0]
    assert.equal(d5Crash?.status, 'interrupted', 'Active turn settles to interrupted on crash')
    assert.equal(d6Crash?.status, 'interrupted', 'pendingSteeredChats settles to interrupted on crash')

    console.log('PASS [R5-REL-01]: Claude steer() confirmation, AsyncQueue unpulled removal, no false completed, and pendingSteeredChats settlement verified')
  }

  // =========================================================================
  // TEST 2 (R5-REL-03): currentTask ordering (notifySessionSchedule, publishReply, endReplyTurn),
  //                     clearing on turn-end/error/interrupted, & 10s idle crash safety
  // =========================================================================
  {
    const empTask = await createReadyClaudeEmployee('TaskLifecycleEmp')
    const empObserver = await createReadyClaudeEmployee('ScheduleObserverEmp', 'secretary')
    const ctrlTask = sdkMock.getEmployeeController(empTask.id)

    // Create a session.completed event schedule watching empTask so we prove notifySessionSchedule
    // receives the exact non-undefined state.currentTask.messageId BEFORE currentTask is cleared!
    const watchJob = await opCall('schedule.create', {
      spec: {
        name: 'Watch TaskLifecycleEmp Completion',
        action: { type: 'agent', employeeId: empObserver.id, prompt: 'Observed completion' },
        rule: { kind: 'event', event: 'session.completed', employeeId: empTask.id, cooldownSeconds: 0 },
      },
    })

    // 2a: Normal session:turn-end preserves notifySessionSchedule, publishReply & endReplyTurn taskId, then clears currentTask
    ctrlTask.holdWork = true
    const opened = await core.startSession({ cardId: empTask.id })
    const sendRes = await opCall('session.send', { id: opened.sessionId, text: 'VERIFY_TURN_END_ORDERING' })
    const activeTaskId = sendRes.messageId
    assert.ok(typeof activeTaskId === 'string' && activeTaskId.length > 0, 'Active turn must assign currentTask.messageId')
    await until(() => ctrlTask.activeGate, 'VERIFY_TURN_END_ORDERING held')
    assert.equal(core.getLive(opened.sessionId)?.currentTask?.messageId, activeTaskId)
    assert.equal(core.sessionInfo(opened.sessionId)?.currentTask?.messageId, activeTaskId)

    ctrlTask.holdWork = false
    ctrlTask.activeGate.release()
    await until(() => !core.getLive(opened.sessionId)?.running, 'VERIFY_TURN_END_ORDERING finished')

    // Immediately after normal turn-end, currentTask MUST be cleared across Live, sessionInfo, and sessionSnapshot!
    assert.equal(core.getLive(opened.sessionId)?.currentTask, undefined, 's.currentTask must be cleared after session:turn-end')
    assert.equal(core.sessionInfo(opened.sessionId)?.currentTask, undefined, 'sessionInfo().currentTask must be undefined after turn-end')
    assert.equal(core.sessionSnapshot(opened.sessionId, true)?.currentTask, undefined, 'sessionSnapshot().currentTask must be undefined after turn-end')

    // Verify publishReply ran with the exact non-undefined turnKey === activeTaskId BEFORE currentTask was cleared!
    const storedCardAfterTurn = core.readStoreReadOnly().sessions.find((c) => c.id === empTask.id)
    assert.ok(
      storedCardAfterTurn?.lastReply?.text?.includes('VERIFY_TURN_END_ORDERING'),
      `publishReply must record lastReply before currentTask is cleared, got: ${JSON.stringify(storedCardAfterTurn?.lastReply)}`,
    )
    const transcriptItems = (await opCall('session.transcript', { id: opened.sessionId })).items
    const lastAssistantItem = [...transcriptItems].reverse().find((it) => it.role === 'assistant')
    const lastAssistantText = lastAssistantItem?.blocks?.find((b) => b.kind === 'text')?.text?.trim()
    const expectedReplyId = createHash('sha256')
      .update(JSON.stringify([activeTaskId, lastAssistantItem?.id, lastAssistantText]))
      .digest('hex')
    assert.equal(
      storedCardAfterTurn.lastReply.id,
      expectedReplyId,
      'publishReply hash must bind exact activeTaskId (proving currentTask was cleared AFTER publishReply)',
    )

    // Verify notifySessionSchedule ran with event.id === activeTaskId BEFORE currentTask was cleared!
    const triggeredRun = await until(async () => {
      const hist = await opCall('schedule.history', { id: watchJob.id, limit: 10 })
      const runs = Array.isArray(hist) ? hist : hist.runs
      return runs?.find((r) => r.event?.id === activeTaskId)
    }, 'session.completed schedule triggered with exact activeTaskId')
    assert.equal(triggeredRun.event.id, activeTaskId, 'notifySessionSchedule must receive exact taskId before clearing')

    // 2b: Failed turn clears s.currentTask; idle child crash within 10s (CRASH_OUTCOME_WINDOW_MS) MUST NOT overwrite 'failed' with 'interrupted'!
    const groupFail = await opCall('chat.create', { name: 'R5-03 Idle Crash Safety Group', members: [empTask.id] })
    ctrlTask.holdWork = true
    ctrlTask.autoPumpSteerMode = 'confirm'
    ctrlTask.failWorkError = 'Deterministic model execution failure'
    ctrlTask.crashIdleFn = 'armed'

    const mFailPrimary = await opCall('chat.send', {
      id: groupFail.id,
      text: 'FAIL_TURN_PRIMARY',
      mentions: [empTask.id],
      clientMessageId: 'r5-03-fail-1',
    })
    await until(() => ctrlTask.activeGate?.text.includes('FAIL_TURN_PRIMARY'), 'FAIL_TURN_PRIMARY held')

    const mFailSteered = await opCall('chat.send', {
      id: groupFail.id,
      text: 'FAIL_TURN_STEERED',
      mode: 'steer',
      mentions: [empTask.id],
      clientMessageId: 'r5-03-fail-2',
    })
    assert.equal(mFailSteered.deliveries[0].status, 'running')

    // Finish the turn with an execution error (session remains alive & becomes idle)
    ctrlTask.holdWork = false
    ctrlTask.autoPumpSteerMode = 'off'
    ctrlTask.activeGate.release()

    await until(async () => {
      const h = await opCall('chat.history', { id: groupFail.id, limit: 20 })
      const d1 = h.messages.find((m) => m.id === mFailPrimary.id)?.deliveries?.[0]
      const d2 = h.messages.find((m) => m.id === mFailSteered.id)?.deliveries?.[0]
      return d1?.status === 'failed' && d2?.status === 'failed'
    }, 'Both primary and steered deliveries settle to failed')

    ctrlTask.failWorkError = null
    const liveAfterFail = core.getLive(opened.sessionId)
    assert.ok(liveAfterFail && !liveAfterFail.running, 'Session is alive and idle after failed turn')
    assert.equal(liveAfterFail.currentTask, undefined, 's.currentTask MUST be cleared after failed turn')
    assert.equal(core.sessionInfo(opened.sessionId)?.currentTask, undefined)

    // Now (< 100ms later, well inside the 10,000ms CRASH_OUTCOME_WINDOW_MS!), crash the IDLE child process!
    await until(() => typeof ctrlTask.triggerIdleCrash === 'function', 'Idle iterator armed')
    ctrlTask.crashIdleFn = null
    ctrlTask.triggerIdleCrash('Idle subprocess died 50ms after failed turn')
    await until(() => !core.getLive(opened.sessionId), 'Idle crashed session evicted')

    const histAfterIdleCrash = await opCall('chat.history', { id: groupFail.id, limit: 20 })
    const d1AfterCrash = histAfterIdleCrash.messages.find((m) => m.id === mFailPrimary.id)?.deliveries?.[0]
    const d2AfterCrash = histAfterIdleCrash.messages.find((m) => m.id === mFailSteered.id)?.deliveries?.[0]
    assert.equal(
      d1AfterCrash?.status,
      'failed',
      `Idle crash within 10s MUST NOT overwrite primary 'failed' delivery with '${d1AfterCrash?.status}'`,
    )
    assert.equal(
      d2AfterCrash?.status,
      'failed',
      `Idle crash within 10s MUST NOT overwrite steered 'failed' delivery with '${d2AfterCrash?.status}'`,
    )

    // 2c: session:interrupted also clears s.currentTask cleanly
    const reopened = await core.startSession({ cardId: empTask.id })
    ctrlTask.holdWork = true
    await opCall('session.send', { id: reopened.sessionId, text: 'INTERRUPT_CLEAR_TASK_CHECK' })
    await until(() => ctrlTask.activeGate?.text.includes('INTERRUPT_CLEAR_TASK_CHECK'), 'INTERRUPT_CLEAR_TASK_CHECK held')
    assert.ok(core.getLive(reopened.sessionId)?.currentTask?.messageId, 'currentTask set while running')

    ctrlTask.holdWork = false
    await opCall('session.interrupt', { id: reopened.sessionId })
    await until(() => !core.getLive(reopened.sessionId)?.running, 'interrupted turn idle')
    assert.equal(core.getLive(reopened.sessionId)?.currentTask, undefined, 's.currentTask cleared on session:interrupted')
    assert.equal(core.sessionInfo(reopened.sessionId)?.currentTask, undefined, 'sessionInfo().currentTask cleared on session:interrupted')

    // =========================================================================
    // TEST 3 (R5-REL-03): Synchronous slash commands leave s.currentTask === undefined
    // =========================================================================
    for (const slash of ['/status', '/help', '/plan', '/normal', '/model', '/permissions']) {
      const slashRes = await opCall('session.send', { id: reopened.sessionId, text: slash })
      assert.equal(slashRes.sent, true, `Expected ${slash} to return sent: true`)
      assert.equal(
        core.getLive(reopened.sessionId)?.currentTask,
        undefined,
        `Synchronous slash command '${slash}' MUST leave s.currentTask === undefined`,
      )
      assert.equal(
        core.sessionInfo(reopened.sessionId)?.currentTask,
        undefined,
        `Synchronous slash command '${slash}' MUST leave sessionInfo().currentTask === undefined`,
      )
    }

    console.log('PASS [R5-REL-03]: currentTask ordering, turn-end/error/interrupted clearing, 10s idle crash safety, and slash command undefined currentTask verified')
  }

  // =========================================================================
  // TEST 4 (R5-REL-06a): state.finished outer catch prevents unhandled rejections
  //                      and forwards normalized failure to host.onEnded
  // =========================================================================
  {
    const cardId = 'emp_r5_03_outer_catch'
    const empCwd = path.join(temp, 'cwd-outer-catch')
    fs.mkdirSync(empCwd, { recursive: true })

    // 4a: recycleAfterPulledSteer (!wasRunning) where replacement createClaudeQuery throws synchronously
    let createCallCount = 0
    let finishFirstTurn
    sdkMock.setCustomClaudeQueryFactory(({ prompt }) => {
      createCallCount += 1
      if (createCallCount === 2) {
        throw new Error('Replacement createClaudeQuery exploded synchronously')
      }
      let closed = false
      const iter = prompt[Symbol.asyncIterator]()
      // Actively pull from prompt so steerItem is pulled-but-unconfirmed before result, triggering recycleAfterPulledSteer!
      const pulled = []
      let wake
      ;(async () => {
        while (!closed) {
          const n = await iter.next()
          if (n.done || closed) break
          pulled.push(n.value)
          wake?.()
        }
      })()

      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 's_outer_1', model: 'claude-sonnet-4-6', slash_commands: [] }
        while (!closed && pulled.length === 0) {
          await new Promise((r) => {
            wake = r
          })
          wake = null
        }
        if (closed) return
        pulled.shift()
        yield {
          type: 'stream_event',
          session_id: 's_outer_1',
          parent_tool_use_id: null,
          event: { type: 'message_start', message: { id: 'm_o1', role: 'assistant', content: [] } },
        }
        await new Promise((r) => {
          finishFirstTurn = r
        })
        // Yield result WITHOUT echoing steerItem.uuid -> state.running becomes false, recycleAfterPulledSteer = true,
        // and createCallCount === 2 throws inside state.finished while !wasRunning!
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 's_outer_1',
          usage: { input_tokens: 1, output_tokens: 1 },
          total_cost_usd: 0,
        }
      })()

      return Object.assign(gen, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
        interrupt: async () => {},
        close: () => {
          closed = true
          wake?.()
        },
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })

    const card = {
      id: cardId,
      title: 'Outer Catch Claude',
      cwd: empCwd,
      engine: 'claude',
      createdAt: Date.now(),
      managementRole: 'employee',
      initialization: { status: 'ready' },
    }
    core.withCaller(core.operatorContext(), () => {
      core.patchSession(cardId, card)
    })

    let capturedState
    let openFlag = true
    const endedCalls = []
    await core.openClaude({
      args: { cardId, engine: 'claude', model: 'claude-sonnet-4-6' },
      card,
      kind: 'worker',
      engine: 'claude',
      cardId,
      sessionId: 'sess_outer_catch_4a',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          capturedState = st
        },
        isOpen: () => openFlag,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: () => {},
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, failure) => {
          openFlag = false
          endedCalls.push({ id, failure })
        },
      },
    })

    capturedState.driver.send('TRIGGER_RECYCLE_THROW', [], 'task_outer_1')
    await until(() => typeof finishFirstTurn === 'function', 'Turn 1 started in 4a')
    const steer4a = capturedState.driver.steer('PULLED_BEFORE_RECYCLE_THROW')
    await sleep(20) // Ensure background reader pulled steerItem from AsyncQueue
    finishFirstTurn()
    await assert.rejects(() => steer4a, /Turn ended before steered message could be injected/)

    // Await state.finished & allow tick for any stray unhandledRejection events
    await capturedState.finished
    await sleep(40)

    assert.equal(unhandledRejections.length, 0, `Expected 0 unhandled rejections in 4a, got ${unhandledRejections.length}`)
    assert.equal(endedCalls.length, 1, 'host.onEnded must be called once when replacement createClaudeQuery throws')
    assert.match(
      endedCalls[0].failure ?? '',
      /Replacement createClaudeQuery exploded synchronously/,
      'host.onEnded must receive normalized failure message even when !wasRunning',
    )

    // 4b: shouldReconnect where replacement createClaudeQuery throws synchronously
    let reconnectCalls = 0
    sdkMock.setCustomClaudeQueryFactory(({ prompt }) => {
      reconnectCalls += 1
      if (reconnectCalls === 2) {
        throw new Error('Reconnect createClaudeQuery failed synchronously')
      }
      const gen = (async function* () {
        for await (const _m of prompt) {
          // Die before emitting any output -> triggers shouldReconnect!
          return
        }
      })()
      return Object.assign(gen, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })

    let capturedState4b
    let openFlag4b = true
    const endedCalls4b = []
    await core.openClaude({
      args: { cardId, engine: 'claude', model: 'claude-sonnet-4-6' },
      card,
      kind: 'worker',
      engine: 'claude',
      cardId,
      sessionId: 'sess_outer_catch_4b',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          capturedState4b = st
        },
        isOpen: () => openFlag4b,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: () => {},
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, failure) => {
          openFlag4b = false
          endedCalls4b.push({ id, failure })
        },
      },
    })

    capturedState4b.driver.send('TRIGGER_RECONNECT_THROW', [], 'task_outer_2')
    await capturedState4b.finished
    await sleep(40)

    assert.equal(unhandledRejections.length, 0, `Expected 0 unhandled rejections in 4b, got ${unhandledRejections.length}`)
    assert.equal(endedCalls4b.length, 1, 'host.onEnded must be called once when reconnect createClaudeQuery throws')
    assert.match(endedCalls4b[0].failure ?? '', /Reconnect createClaudeQuery failed synchronously/)

    // 4c: shouldFallback (clonedContext fallback) where fallback createClaudeQuery throws inside state.finished
    const fallbackCardId = 'emp_r5_03_fallback_catch'
    const fallbackCard = {
      id: fallbackCardId,
      title: 'Fallback Catch Claude',
      cwd: empCwd,
      engine: 'claude',
      createdAt: Date.now(),
      managementRole: 'employee',
      initialization: { status: 'ready' },
      claudeSessionId: 'stale_seeded_sid',
      clonedContext: {
        mode: 'native-seeded',
        hasFallbackPrompt: true,
        pendingInjection: false,
        clonedAt: Date.now(),
        sourceEmployeeId: 'src_emp',
        sourceTitle: 'Source Emp',
        sourceEngine: 'claude',
      },
    }
    core.withCaller(core.operatorContext(), () => {
      core.patchSession(fallbackCardId, fallbackCard)
    })

    let fallbackCalls = 0
    sdkMock.setCustomClaudeQueryFactory(({ prompt }) => {
      fallbackCalls += 1
      if (fallbackCalls === 2) {
        throw new Error('Cloned fallback createClaudeQuery threw synchronously')
      }
      const gen = (async function* () {
        for await (const _m of prompt) {
          // Error result before any output triggers shouldFallback at line 260 (with lastError === undefined!)
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['Seeded session missing'],
            session_id: 'stale_seeded_sid',
            usage: { input_tokens: 0, output_tokens: 0 },
            total_cost_usd: 0,
          }
        }
      })()
      return Object.assign(gen, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })

    let capturedState4c
    let openFlag4c = true
    const endedCalls4c = []
    await core.openClaude({
      args: { cardId: fallbackCardId, engine: 'claude', model: 'claude-sonnet-4-6', claudeSessionId: 'stale_seeded_sid' },
      card: fallbackCard,
      kind: 'worker',
      engine: 'claude',
      cardId: fallbackCardId,
      sessionId: 'sess_outer_catch_4c',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          capturedState4c = st
        },
        isOpen: () => openFlag4c,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: () => {},
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, failure) => {
          openFlag4c = false
          endedCalls4c.push({ id, failure })
        },
      },
    })

    capturedState4c.driver.send('TRIGGER_FALLBACK_THROW', [], 'task_outer_3')
    await capturedState4c.finished
    await sleep(40)

    assert.equal(unhandledRejections.length, 0, `Expected 0 unhandled rejections in 4c, got ${unhandledRejections.length}`)
    assert.equal(endedCalls4c.length, 1, 'host.onEnded must be called once when fallback createClaudeQuery throws')
    assert.match(endedCalls4c[0].failure ?? '', /Cloned fallback createClaudeQuery threw synchronously/)

    sdkMock.setCustomClaudeQueryFactory(null)
    console.log('PASS [R5-REL-06a]: state.finished outer catch prevents unhandled rejections and passes normalized failure to host.onEnded')
  }

  assert.equal(unhandledRejections.length, 0, 'Zero unhandled Promise rejections across entire Seat 03 suite')
  console.log('ALL PASS: Round 5 Seat 03 regression suite (R5-REL-01, R5-REL-03, R5-REL-06a)')
} finally {
  process.off('unhandledRejection', onUnhandledRejection)
  unsubscribeEvents?.()
  if (stopRuntime) await stopRuntime().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
