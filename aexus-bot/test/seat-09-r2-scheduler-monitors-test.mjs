// Round 2 Seat 09 regression suite:
//   Test 1 (NN-10): Zero 250ms busy polling, exponential per-employee retry backoff, & <50ms wake on turn completion
//   Test 2 (NN-10): stopScheduler() <500ms fast abort under hanging startSession + rearmOnGracefulStop + late close cleanup
//   Test 3 (NN-11): script-monitors.ts debounced lastEventId persistence (<=3 writes for 100 rapid JSONL lines)
//   Test 4 (NN-08): script-monitor-process.ts defense-in-depth environment secret scrub
//   Test 5 (NN-12 & R2-PRF-01): scheduler/service.ts decomposition (<800 LOC), run-log compaction, 0 cycles, 0 readStore()
// Strictly uses isolated temporary AEXUS_BOT_HOME and deterministic local fixtures (zero paid/network calls, zero visible windows).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-09-r2-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  // ===========================================================================
  // Test 1: NN-10 Zero 250ms Busy Spin, Per-Employee Backoff & <50ms Event Wake
  // ===========================================================================
  {
    const t1Home = path.join(temp, 't1-home')
    const t1Work = path.join(temp, 't1-work')
    fs.mkdirSync(path.join(t1Work, 'emp_busy'), { recursive: true })
    fs.mkdirSync(t1Home, { recursive: true })

    const mockSessionsPath = path.join(temp, 't1-mock-sessions.mjs')
    fs.writeFileSync(
      mockSessionsPath,
      `const listeners = new Set()
let employeeBusy = false
let reserveProbes = 0
let startedTasks = []
const liveMap = new Map()

export function setEmployeeBusy(flag) { employeeBusy = flag }
export function resetProbeCount() { reserveProbes = 0 }
export function getProbeCount() { return reserveProbes }
export function getStartedTasks() { return startedTasks }
export function emitSessionEvent(channel, payload) {
  for (const fn of [...listeners]) fn(channel, payload)
}
export function onSessionEvent(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
export function getLive(id) { return liveMap.get(id) }
export function sessionInfo() { return { models: [] } }
export function reserveEmployee(cardId, owner) {
  reserveProbes += 1
  if (employeeBusy) throw new Error('Employee is busy')
  return () => {}
}
export async function startSession(args, owner) {
  const sessionId = 'sess_' + (startedTasks.length + 1)
  liveMap.set(sessionId, {
    cardId: args.cardId,
    model: 'gpt-6-luna',
    effort: 'low',
    thinkingEnabled: false,
    fastMode: false,
    planMode: false,
    running: false,
    driver: { whenIdle: async () => {} },
  })
  return { sessionId, cwd: ${JSON.stringify(path.join(t1Work, 'emp_busy'))}, engine: 'codex' }
}
export async function setModel() { return true }
export async function setEffort() { return true }
export async function setThinking() { return true }
export async function setPlanMode() { return true }
export async function setFastMode() { return true }
export async function closeSession(id) { liveMap.delete(id); return true }
export async function sendMessage(id, prompt, owner) {
  startedTasks.push({ id, prompt, owner, at: Date.now() })
  queueMicrotask(() => {
    emitSessionEvent('session:result', { sessionId: id, cardId: 'emp_busy', success: true })
    emitSessionEvent('session:turn-end', { sessionId: id, cardId: 'emp_busy' })
  })
  return true
}
`,
    )

    const t1Bundle = path.join(temp, 't1-bundle.cjs')
    await build({
      stdin: {
        contents: `
          export { startScheduler, stopScheduler, scheduleRequest, notifyScheduleEvent, wakeScheduler } from './src/main/scheduler/service'
          export { patchSession } from './src/main/store'
          export { operatorContext, withCaller } from './src/main/authorization'
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: t1Bundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      plugins: [
        {
          name: 'mock-sessions-t1',
          setup(b) {
            b.onResolve({ filter: /^\.\.\/sessions$/ }, (args) => {
              if (args.importer.includes(path.join('src', 'main', 'scheduler'))) {
                return { path: mockSessionsPath, external: true }
              }
              return null
            })
          },
        },
      ],
      logLevel: 'silent',
    })

    const t1Runner = path.join(temp, 't1-runner.mjs')
    fs.writeFileSync(
      t1Runner,
      `import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

let interval250Count = 0
const origSetInterval = globalThis.setInterval
globalThis.setInterval = function(fn, ms, ...rest) {
  if (ms === 250) interval250Count += 1
  return origSetInterval(fn, ms, ...rest)
}

const sessionsMock = await import(${JSON.stringify(pathToFileURL(mockSessionsPath).href)})
const svc = require(${JSON.stringify(t1Bundle)})
const asOp = (fn) => svc.withCaller(svc.operatorContext(), fn)

asOp(() => {
  svc.patchSession('emp_busy', {
    title: 'Busy Analyst',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    cwd: ${JSON.stringify(path.join(t1Work, 'emp_busy'))},
    managementRole: 'employee',
    initialization: { status: 'ready' },
    createdAt: Date.now(),
  })
})

svc.startScheduler(() => {})
assert.equal(interval250Count, 0, 'Scheduler must not use a 250ms setInterval polling loop')

// 1) Create an idle timer schedule due in 60s + a signal event schedule on emp_busy
await asOp(() =>
  svc.scheduleRequest('create', {
    spec: {
      name: 'Future 60s Job',
      action: { type: 'agent', employeeId: 'emp_busy', prompt: 'Future work' },
      afterSeconds: 60,
    },
  }),
)
const evJob = await asOp(() =>
  svc.scheduleRequest('create', {
    spec: {
      name: 'Event Job On Busy Employee',
      action: { type: 'agent', employeeId: 'emp_busy', prompt: 'Handle signal promptly' },
      rule: { kind: 'event', event: 'signal', cooldownSeconds: 0 },
    },
  }),
)

// Mark employee busy and trigger event
sessionsMock.setEmployeeBusy(true)
sessionsMock.resetProbeCount()
const trig = await asOp(() => svc.scheduleRequest('trigger', { id: evJob.id, eventId: 'sig_busy_1' }))
assert.equal(trig.status, 'queued', 'Event must queue cleanly when target employee is busy')
assert.equal(sessionsMock.getProbeCount(), 1, 'Initial claimEvent probes employee availability once')

// Wait 1,000ms while employee stays busy:
// Under old 250ms setInterval, drainEvent hammered 4-5 more times/sec.
// With exponential backoff (500ms -> 1000ms -> 2000ms -> 5000ms), at most 1 retry probe occurs at ~500ms,
// and 0 probes occur during the subsequent 500ms..1400ms window!
sessionsMock.resetProbeCount()
await new Promise((r) => setTimeout(r, 1000))
const probesIn1s = sessionsMock.getProbeCount()
assert.ok(probesIn1s <= 1, 'Expected <= 1 backoff retry probe across 1000ms while employee is busy, got ' + probesIn1s)

// Verify zero probes during the active 1000ms backoff window (t = 1000ms..1350ms)
sessionsMock.resetProbeCount()
await new Promise((r) => setTimeout(r, 350))
assert.equal(sessionsMock.getProbeCount(), 0, 'drainEvent must skip probing while inside per-employee backoff window')

// Now employee finishes active turn -> emit session:turn-end hook; event job must wake & start in <50ms!
sessionsMock.setEmployeeBusy(false)
const wakeStart = Date.now()
sessionsMock.emitSessionEvent('session:turn-end', { sessionId: 'user_turn_1', cardId: 'emp_busy' })

while (sessionsMock.getStartedTasks().length === 0 && Date.now() - wakeStart < 400) {
  await new Promise((r) => setTimeout(r, 5))
}
assert.equal(sessionsMock.getStartedTasks().length, 1, 'Queued event schedule must launch when employee turn ends')
const wakeLatencyMs = sessionsMock.getStartedTasks()[0].at - wakeStart
assert.ok(wakeLatencyMs < 50, 'Expected wake-on-event dispatch in <50ms after turn-end, got ' + wakeLatencyMs + 'ms')

await svc.stopScheduler()
console.log('T1_OK wakeLatencyMs=' + wakeLatencyMs + ' probesIn1s=' + probesIn1s)
`,
    )

    const r1 = spawnSync(process.execPath, [t1Runner], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: t1Home,
        AEXUS_BOT_WORKSPACES: t1Work,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: t1Work,
      },
    })
    assert.equal(r1.status, 0, `Test 1 failed:\n${r1.stderr || r1.stdout}`)
    assert.match(r1.stdout, /T1_OK/)
    pass('Test 1 (NN-10): zero 250ms busy spin, exponential per-employee retry backoff, and <50ms wake on turn-end')
  }

  // ===========================================================================
  // Test 2: NN-10 stopScheduler() Fast Abort Under 30s Hanging startSession
  // ===========================================================================
  {
    const t2Home = path.join(temp, 't2-home')
    const t2Work = path.join(temp, 't2-work')
    fs.mkdirSync(path.join(t2Work, 'emp_ssh'), { recursive: true })
    fs.mkdirSync(t2Home, { recursive: true })

    const mockHangingSessions = path.join(temp, 't2-hanging-sessions.mjs')
    fs.writeFileSync(
      mockHangingSessions,
      `const listeners = new Set()
let enterStartResolve = null
export const enteredStartSession = new Promise((r) => { enterStartResolve = r })
let resolveHangingStart = null
const closedSessionIds = []

export function getClosedSessionIds() { return closedSessionIds }
export function releaseHangingStart(sessionId = 'late_ssh_sess_1') {
  resolveHangingStart?.({ sessionId, cwd: '/remote/work', engine: 'codex' })
}
export function onSessionEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) }
export function getLive() { return undefined }
export function sessionInfo() { return { models: [] } }
export function reserveEmployee() { return () => {} }
export function startSession() {
  enterStartResolve?.()
  // Simulate a 30s hanging SSH checkRemote / prepareRemote call that does NOT accept signal directly
  return new Promise((resolve) => {
    resolveHangingStart = resolve
    const t = setTimeout(() => resolve({ sessionId: 'timeout_30s_sess', cwd: '/remote/work', engine: 'codex' }), 30000)
    t.unref?.()
  })
}
export async function setModel() { return true }
export async function setEffort() { return true }
export async function setThinking() { return true }
export async function setPlanMode() { return true }
export async function setFastMode() { return true }
export async function closeSession(id) { closedSessionIds.push(id); return true }
export async function sendMessage() { throw new Error('sendMessage must not run after abort') }
`,
    )

    const t2Bundle = path.join(temp, 't2-bundle.cjs')
    await build({
      stdin: {
        contents: `
          export { startScheduler, stopScheduler, scheduleRequest } from './src/main/scheduler/service'
          export { patchSession } from './src/main/store'
          export { operatorContext, withCaller } from './src/main/authorization'
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: t2Bundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      plugins: [
        {
          name: 'mock-sessions-t2',
          setup(b) {
            b.onResolve({ filter: /^\.\.\/sessions$/ }, (args) => {
              if (args.importer.includes(path.join('src', 'main', 'scheduler'))) {
                return { path: mockHangingSessions, external: true }
              }
              return null
            })
          },
        },
      ],
      logLevel: 'silent',
    })

    const t2Runner = path.join(temp, 't2-runner.mjs')
    fs.writeFileSync(
      t2Runner,
      `import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const sessionsMock = await import(${JSON.stringify(pathToFileURL(mockHangingSessions).href)})
const svc = require(${JSON.stringify(t2Bundle)})
const asOp = (fn) => svc.withCaller(svc.operatorContext(), fn)

asOp(() => {
  svc.patchSession('emp_ssh', {
    title: 'Remote SSH Worker',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    cwd: ${JSON.stringify(path.join(t2Work, 'emp_ssh'))},
    managementRole: 'employee',
    initialization: { status: 'ready' },
    createdAt: Date.now(),
  })
})

svc.startScheduler(() => {})

// Create a scheduled 'once' job due in 1 second (trigger === 'scheduled') so rearmOnGracefulStop applies!
const created = await asOp(() =>
  svc.scheduleRequest('create', {
    spec: {
      name: 'Hanging SSH Scheduled Run',
      action: { type: 'agent', employeeId: 'emp_ssh', prompt: 'Run over remote SSH' },
      afterSeconds: 1,
      graceSeconds: 120,
    },
  }),
)
const originalScheduledAt = created.nextAt
assert.ok(originalScheduledAt, 'Expected initial scheduled nextAt')

// Wait until scheduler fires the due job and enters the 30s-hanging startSession()
// (Keep event loop alive during the 1s wait because scheduler wakeTimer is intentionally .unref()'d!)
const keepAlive = setInterval(() => {}, 100)
try {
  await sessionsMock.enteredStartSession
} finally {
  clearInterval(keepAlive)
}

// Now invoke stopScheduler() while startSession() is completely hung!
const stopStartedAt = Date.now()
await svc.stopScheduler()
const stopElapsedMs = Date.now() - stopStartedAt
assert.ok(stopElapsedMs < 500, 'stopScheduler() must abort hanging startSession in <500ms, took ' + stopElapsedMs + 'ms')

// Verify run status 'cancelled' ('Service is stopping') in schedule-runs.jsonl
const runsFile = path.join(${JSON.stringify(t2Home)}, 'schedule-runs.jsonl')
const runs = fs.readFileSync(runsFile, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
const finalRun = runs.filter((r) => r.jobId === created.id).at(-1)
assert.ok(finalRun, 'Expected persisted run record in schedule-runs.jsonl')
assert.equal(finalRun.status, 'cancelled')
assert.equal(finalRun.message, 'Service is stopping')

// Verify rearmOnGracefulStop restored nextAt and occurrences in schedules.json!
const savedSchedules = JSON.parse(fs.readFileSync(path.join(${JSON.stringify(t2Home)}, 'schedules.json'), 'utf8'))
const savedJob = savedSchedules.jobs.find((j) => j.id === created.id)
assert.ok(savedJob)
assert.equal(savedJob.nextAt, originalScheduledAt, 'rearmOnGracefulStop must restore due nextAt')
assert.equal(savedJob.occurrences, 0, 'rearmOnGracefulStop must roll back occurrences count')

// Verify detached late-resolving startSession handle is automatically closed without leaking!
sessionsMock.releaseHangingStart('late_ssh_sess_99')
await new Promise((r) => setTimeout(r, 20))
assert.deepEqual(sessionsMock.getClosedSessionIds(), ['late_ssh_sess_99'], 'Late startSession resolution after abort must closeSession cleanly')

console.log('T2_OK stopElapsedMs=' + stopElapsedMs)
`,
    )

    const r2 = spawnSync(process.execPath, [t2Runner], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: t2Home,
        AEXUS_BOT_WORKSPACES: t2Work,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: t2Work,
      },
    })
    assert.equal(r2.status, 0, `Test 2 failed:\n${r2.stderr || r2.stdout}`)
    assert.match(r2.stdout, /T2_OK/)
    pass('Test 2 (NN-10): stopScheduler() resolves in <500ms under hanging startSession, preserves rearmOnGracefulStop, and closes late sessions')
  }

  // ===========================================================================
  // Test 3 & Test 4: NN-11 Debounced lastEventId (<=3 writes for 100 lines)
  //                  & NN-08 Script Monitor Env Secret Scrub
  // ===========================================================================
  {
    const t3Home = path.join(temp, 't3-home')
    const t3Work = path.join(temp, 't3-work')
    const empDir = path.join(t3Work, 'emp_mon')
    fs.mkdirSync(empDir, { recursive: true })
    fs.mkdirSync(t3Home, { recursive: true })

    const t3Bundle = path.join(temp, 't3-monitors.cjs')
    await build({
      stdin: {
        contents: `
          export { startScriptMonitors, stopScriptMonitors, monitorRequest, monitorRecord } from './src/main/script-monitors'
          export { sanitizeMonitorEnv } from './src/main/script-monitor-process'
          export { patchSession } from './src/main/store'
          export { operatorContext, withCaller } from './src/main/authorization'
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: t3Bundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const burstScript = path.join(empDir, 'burst-100.mjs')
    fs.writeFileSync(
      burstScript,
      `// Emit 100 rapid JSONL event lines in separate writes within ~25ms, then exit cleanly
for (let i = 1; i <= 100; i++) {
  process.stdout.write(JSON.stringify({ id: 'ev_' + String(i).padStart(3, '0'), data: { seq: i } }) + '\\n')
}
setTimeout(() => process.exit(0), 25)
`,
    )

    const envDumpScript = path.join(empDir, 'dump-env.mjs')
    fs.writeFileSync(
      envDumpScript,
      `process.stdout.write(JSON.stringify({ id: 'env_probe_1', data: process.env }) + '\\n')
`,
    )

    const t3Runner = path.join(temp, 't3-runner.mjs')
    fs.writeFileSync(
      t3Runner,
      `import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const monitorsFile = path.join(${JSON.stringify(t3Home)}, 'script-monitors.json')
let monitorFileWrites = 0
const origRenameSync = fs.renameSync.bind(fs)
const origRenameAsync = fsp.rename.bind(fsp)
fs.renameSync = function(src, dest, ...rest) {
  if (String(dest) === monitorsFile) monitorFileWrites += 1
  return origRenameSync(src, dest, ...rest)
}
fsp.rename = async function(src, dest, ...rest) {
  if (String(dest) === monitorsFile) monitorFileWrites += 1
  return origRenameAsync(src, dest, ...rest)
}

const mod = require(${JSON.stringify(t3Bundle)})
const asOp = (fn) => mod.withCaller(mod.operatorContext(), fn)

asOp(() => {
  mod.patchSession('emp_mon', {
    title: 'Monitor Owner',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    cwd: ${JSON.stringify(empDir)},
    managementRole: 'employee',
    accessMode: 'trusted',
    initialization: { status: 'ready' },
    createdAt: Date.now(),
  })
})

const events = []
mod.startScriptMonitors((ev) => events.push(ev))

// --- Test 3: 100 rapid JSONL lines within 50ms -> <= 3 writes to script-monitors.json ---
const burstMon = await asOp(() =>
  mod.monitorRequest('monitor.create', {
    employee: 'emp_mon',
    name: 'Rapid 100-Line Monitor',
    program: [process.execPath, ${JSON.stringify(burstScript)}],
  }),
)

monitorFileWrites = 0 // Count writes across start + 100 stdout JSONL events + exit flush
await asOp(() => mod.monitorRequest('monitor.start', { id: burstMon.id }))

for (let i = 0; i < 200; i++) {
  if (events.some((e) => e.type === 'monitor.exited' && e.monitorId === burstMon.id)) break
  await new Promise((r) => setTimeout(r, 20))
}

const burstOutputs = events.filter((e) => e.type === 'monitor.output' && e.monitorId === burstMon.id)
assert.equal(burstOutputs.length, 100, 'All 100 rapid JSONL events must be published')
assert.equal(burstOutputs.at(-1).id, 'ev_100')
assert.ok(
  monitorFileWrites <= 3,
  'Expected script-monitors.json to be written <= 3 times for 100 rapid lines, got ' + monitorFileWrites,
)
assert.equal(mod.monitorRecord(burstMon.id)?.lastEventId, 'ev_100', 'In-memory monitorRecord must reflect ev_100')
const persistedBurst = JSON.parse(fs.readFileSync(monitorsFile, 'utf8')).find((m) => m.id === burstMon.id)
assert.equal(persistedBurst.lastEventId, 'ev_100', 'On-disk script-monitors.json must persist final lastEventId ev_100')
assert.equal(persistedBurst.state, 'exited')

// --- Test 4: Defense-in-depth env secret scrub ---
const envMon = await asOp(() =>
  mod.monitorRequest('monitor.create', {
    employee: 'emp_mon',
    name: 'Env Secret Probe',
    program: [process.execPath, ${JSON.stringify(envDumpScript)}],
  }),
)
await asOp(() => mod.monitorRequest('monitor.start', { id: envMon.id }))
for (let i = 0; i < 200; i++) {
  if (events.some((e) => e.type === 'monitor.exited' && e.monitorId === envMon.id)) break
  await new Promise((r) => setTimeout(r, 20))
}
const envEvent = events.find((e) => e.type === 'monitor.output' && e.monitorId === envMon.id && e.id === 'env_probe_1')
assert.ok(envEvent, 'Expected env_probe_1 output from monitor')
const childEnv = envEvent.data
const forbiddenKeys = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'CLINE_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AZURE_OPENAI_API_KEY',
  'NOTION_API_KEY',
  'SLACK_BOT_TOKEN',
  'CUSTOM_SERVICE_SECRET',
  'CUSTOM_DB_PASSWORD',
  'CUSTOM_API_CREDENTIAL',
  'AGENTS_CONTROL_TOKEN',
  'AEXUS_BOT_INTERNAL',
]
for (const key of forbiddenKeys) {
  assert.equal(childEnv[key], undefined, 'Leaked forbidden env var to script monitor: ' + key)
}
const serializedEnv = JSON.stringify(childEnv)
assert.ok(!serializedEnv.includes('TOP_SECRET_SEAT09_VALUE'), 'No secret value may appear anywhere in child monitor env')
assert.equal(childEnv.SAFE_PUBLIC_LOCALE_HINT, 'en_US.UTF-8', 'Non-secret user env vars remain available')

await mod.stopScriptMonitors()
console.log('T3_T4_OK writes=' + monitorFileWrites)
`,
    )

    const r3 = spawnSync(process.execPath, [t3Runner], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_HOME: t3Home,
        AEXUS_BOT_WORKSPACES: t3Work,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: t3Work,
        ANTHROPIC_API_KEY: 'sk-ant-TOP_SECRET_SEAT09_VALUE-1',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-TOP_SECRET_SEAT09_VALUE-2',
        OPENAI_API_KEY: 'sk-proj-TOP_SECRET_SEAT09_VALUE-3',
        GEMINI_API_KEY: 'AIza-TOP_SECRET_SEAT09_VALUE-4',
        GOOGLE_API_KEY: 'AIza-TOP_SECRET_SEAT09_VALUE-5',
        DEEPSEEK_API_KEY: 'sk-ds-TOP_SECRET_SEAT09_VALUE-6',
        CLINE_API_KEY: 'cline-TOP_SECRET_SEAT09_VALUE-7',
        GITHUB_TOKEN: 'ghp_TOP_SECRET_SEAT09_VALUE_8',
        GH_TOKEN: 'gho_TOP_SECRET_SEAT09_VALUE_9',
        AWS_SECRET_ACCESS_KEY: 'aws_TOP_SECRET_SEAT09_VALUE_10',
        AWS_ACCESS_KEY_ID: 'AKIA_TOP_SECRET_SEAT09_VALUE_11',
        AZURE_OPENAI_API_KEY: 'az_TOP_SECRET_SEAT09_VALUE_12',
        NOTION_API_KEY: 'ntn_TOP_SECRET_SEAT09_VALUE_13',
        SLACK_BOT_TOKEN: 'xoxb_TOP_SECRET_SEAT09_VALUE_14',
        CUSTOM_SERVICE_SECRET: 'TOP_SECRET_SEAT09_VALUE_15',
        CUSTOM_DB_PASSWORD: 'TOP_SECRET_SEAT09_VALUE_16',
        CUSTOM_API_CREDENTIAL: 'TOP_SECRET_SEAT09_VALUE_17',
        AGENTS_CONTROL_TOKEN: 'TOP_SECRET_SEAT09_VALUE_18',
        AEXUS_BOT_INTERNAL: 'TOP_SECRET_SEAT09_VALUE_19',
        SAFE_PUBLIC_LOCALE_HINT: 'en_US.UTF-8',
      },
    })
    assert.equal(r3.status, 0, `Test 3/4 failed:\n${r3.stderr || r3.stdout}`)
    assert.match(r3.stdout, /T3_T4_OK/)
    pass('Test 3 (NN-11): script-monitors debounces lastEventId (<= 3 writes for 100 rapid JSONL lines) with deterministic exit flush')
    pass('Test 4 (NN-08): script-monitor-process scrubs ANTHROPIC/OPENAI/GEMINI/DEEPSEEK/GITHUB/AWS/*_(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH) secrets')
  }

  // ===========================================================================
  // Test 5: NN-12 Decomposition, Run-Log Compaction, Zero Cycles & Zero readStore()
  // ===========================================================================
  {
    const seat09Files = [
      'src/main/scheduler/access.ts',
      'src/main/scheduler/channel-policy.ts',
      'src/main/scheduler/event-access.ts',
      'src/main/scheduler/execute.ts',
      'src/main/scheduler/run-log.ts',
      'src/main/scheduler/service.ts',
      'src/main/scheduler/time.ts',
      'src/main/scheduler/validation.ts',
      'src/main/script-monitor-process.ts',
      'src/main/script-monitors.ts',
      'src/shared/schedule-schema.ts',
      'src/shared/scheduler.ts',
      'src/shared/script-monitors.ts',
    ]

    for (const rel of seat09Files) {
      const full = path.join(root, rel)
      assert.ok(fs.existsSync(full), `Expected Seat 09 module to exist: ${rel}`)
      const src = fs.readFileSync(full, 'utf8')
      assert.equal(
        /\breadStore\s*\(/.test(src),
        false,
        `${rel} must use readStoreReadOnly() and contain zero mutable readStore() calls`,
      )
    }

    const serviceLines = fs.readFileSync(path.join(root, 'src/main/scheduler/service.ts'), 'utf8').split('\n').length
    assert.ok(serviceLines <= 800, `Expected scheduler/service.ts <= 800 LOC after decomposition, got ${serviceLines}`)

    // Direct run-log.ts unit check: torn trailing line recovery + compaction + symlink rejection
    const runLogOut = path.join(temp, 't5-run-log.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/scheduler/run-log.ts')],
      outfile: runLogOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      logLevel: 'silent',
    })
    const { createRunLogStore } = await import(pathToFileURL(runLogOut).href)
    const logPath = path.join(temp, 't5-runs', 'schedule-runs.jsonl')
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.writeFileSync(
      logPath,
      JSON.stringify({ id: 'run_1', jobId: 'j1', jobName: 'J1', action: { type: 'agent', employeeId: 'e1', engine: 'codex', prompt: 'p' }, trigger: 'manual', scheduledAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', status: 'running' }) +
        '\n' +
        JSON.stringify({ id: 'run_1', jobId: 'j1', jobName: 'J1', action: { type: 'agent', employeeId: 'e1', engine: 'codex', prompt: 'p' }, trigger: 'manual', scheduledAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', status: 'succeeded' }) +
        '\n{"id":"torn_line',
    )
    const store = createRunLogStore(logPath, { historyLimit: 5, compactThreshold: 8 })
    const loaded = store.loadFromDisk()
    assert.equal(loaded.runs.length, 1)
    assert.equal(loaded.runs[0].status, 'succeeded', 'Later JSONL line for same run.id supersedes running state while ignoring torn line')

    const liveRuns = [...loaded.runs]
    for (let i = 2; i <= 10; i++) {
      const r = {
        id: `run_${i}`,
        jobId: 'j1',
        jobName: 'J1',
        action: { type: 'agent', employeeId: 'e1', engine: 'codex', prompt: 'p' },
        trigger: 'manual',
        scheduledAt: '2026-01-01T00:00:00Z',
        startedAt: '2026-01-01T00:00:00Z',
        status: 'succeeded',
      }
      liveRuns.push(r)
      store.queueAppend(r, () => liveRuns)
    }
    await new Promise((r) => setTimeout(r, 60))
    await store.drainAndFlushSync()
    const afterCompact = store.loadFromDisk()
    assert.equal(afterCompact.runs.length, 5, 'Compaction keeps bounded historyLimit runs')
    assert.equal(afterCompact.runs[0].id, 'run_6')
    assert.equal(afterCompact.runs[4].id, 'run_10')

    // Architecture boundary check (0 runtime cycles across src/)
    const archCheck = spawnSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
      cwd: root,
      encoding: 'utf8',
    })
    assert.equal(archCheck.status, 0, archCheck.stderr || archCheck.stdout)
    const parsedArch = JSON.parse(archCheck.stdout)
    assert.deepEqual(parsedArch.after.cycles, [], 'Runtime dependency cycles must remain []')

    pass(`Test 5 (NN-12 & R2-PRF-01): scheduler/service.ts decomposed (${serviceLines} LOC <= 800), run-log compaction verified, 0 readStore() calls, cycles: []`)
  }

  console.log(`ALL SEAT-09 ROUND-2 REGRESSION CHECKS PASSED (${checks.length} suites)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
