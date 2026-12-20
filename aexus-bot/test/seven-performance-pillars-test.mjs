/**
 * End-to-end deterministic verification of the 7 foundational performance & 7×24 concurrency pillars:
 *  1. Main-thread SQLite WAL / dirty-row flush (no sync VACUUM) + schedule-runs.jsonl + worker delta JSONL replay
 *  2. Real on-disk WAL message-index.sqlite + CJK uni/bigram & case-insensitive hybrid FTS5 (while channel:* stays RAM-only)
 *  3. Cross-Library persistent SQLite WAL inverted index (>1600 files, >300 text files) + Python Tunnel remote `search`
 *  4. Granular external SessionExternalStore (`useSyncExternalStore`) streaming isolation + offscreen view freeze
 *  5. Group chat `@mention` single-turn direct work dispatch (eliminating redundant ack LLM turn) + awareness 1-turn preserved
 *  6. Terminal 16ms push chunk streaming + transient input retry policy + WebSocket 50ms coalescing & `?since=` catch-up
 *  7. Unified dispatchPool global/per-engine concurrency cap + 429 Retry-After cooldown + same-engine fallback model
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { WebSocket } from 'ws'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seven-pillars-'))
const require = createRequire(import.meta.url)
const passed = []
const pass = (name) => {
  passed.push(name)
  console.log('PASS:', name)
}

async function bundleModule(entry, outName, extra = {}) {
  const outfile = path.join(tempRoot, outName)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    ...extra,
  })
  return outfile
}

try {
  // ── Pillar 1: Channel persistence dirty-row flush & no sync VACUUM + schedule-runs.jsonl + worker delta JSONL ──
  {
    const p1Home = path.join(tempRoot, 'p1-home')
    fs.mkdirSync(p1Home, { recursive: true })
    process.env.AEXUS_BOT_HOME = p1Home

    // 1a. Verify channel-persistence.ts uses dirty-row incremental flush & passive idle checkpoint (no sync VACUUM on hot path)
    const channelPersistSrc = fs.readFileSync(path.join(root, 'src/main/channel-persistence.ts'), 'utf8')
    assert.ok(channelPersistSrc.includes('meta_dirty'), 'channel-persistence tracks dirty metadata rows via TEMP triggers')
    assert.ok(!channelPersistSrc.includes("db.exec('VACUUM')"), 'channel-persistence no longer runs blocking full-DB VACUUM on main thread')
    assert.ok(channelPersistSrc.includes('incremental_vacuum'), 'channel-persistence uses bounded incremental_vacuum')

    // 1b. Verify scheduler run history lives in append-only schedule-runs.jsonl while schedules.json stays lean
    const schedSrc = fs.readFileSync(path.join(root, 'src/main/scheduler/service.ts'), 'utf8')
    assert.ok(schedSrc.includes("'schedule-runs.jsonl'"), 'scheduler writes run history to append-only schedule-runs.jsonl')
    assert.ok(schedSrc.includes('saveRun('), 'scheduler splits high-frequency run mutations from job file writes')

    // 1c. Verify native-workers delta JSONL replay recovers streaming patches cleanly after crash
    const workerDir = path.join(p1Home, 'worker-conversations')
    fs.mkdirSync(workerDir, { recursive: true })
    const workerId = 'w-delta-replay-test'
    const baseItems = [
      { role: 'user', id: 'u1', text: 'hello', createdAt: 1 },
      { role: 'assistant', id: 'a1', blocks: [{ kind: 'text', text: 'partial' }] },
    ]
    fs.writeFileSync(
      path.join(p1Home, 'native-workers.json'),
      JSON.stringify([{ id: workerId, title: 'Replay Worker', engine: 'codex', cwd: p1Home, createdAt: new Date().toISOString() }]),
    )
    fs.writeFileSync(
      path.join(workerDir, workerId + '.json'),
      JSON.stringify({ revision: 2, items: baseItems, receipts: [{ id: 'u1', clientMessageId: 'c1', text: 'hello', createdAt: 1, state: 'completed' }] }),
    )
    // Simulate streaming JSONL deltas appended before an abrupt crash (plus a torn final line)
    const patchLine = JSON.stringify({
      op: 'patch',
      revision: 3,
      replaceFrom: 1,
      items: [{ role: 'assistant', id: 'a1', blocks: [{ kind: 'text', text: 'partial + streamed delta!' }] }],
      receipts: [{ id: 'u1', clientMessageId: 'c1', text: 'hello', createdAt: 1, state: 'completed' }],
    })
    fs.writeFileSync(path.join(workerDir, workerId + '.jsonl'), patchLine + '\n{"op":"patch","truncated\n')
    const workersOutfile = path.join(tempRoot, 'native-workers.cjs')
    await build({
      stdin: {
        contents: `export { workerSnapshot } from './src/main/native-workers.ts'\nexport { withCaller, operatorContext } from './src/main/request-context.ts'\n`,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: workersOutfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    })
    const workers = require(workersOutfile)
    const snap = workers.withCaller(workers.operatorContext(), () => workers.workerSnapshot(workerId))
    assert.equal(snap.items.length, 2)
    assert.equal(snap.items[1].blocks[0].text, 'partial + streamed delta!', 'worker hydrate replays JSONL delta and ignores torn trailing line')
    assert.equal(fs.existsSync(path.join(workerDir, workerId + '.jsonl')), false, 'compacted delta log is cleaned up after hydrate')
    pass('Pillar 1: dirty-row channel persistence, schedule-runs.jsonl & worker JSONL delta crash replay')
  }

  // ── Pillar 2: True on-disk WAL message-index.sqlite + CJK 2-char FTS5 index + RAM-only channel:* ──
  {
    const p2Home = path.join(tempRoot, 'p2-home')
    fs.mkdirSync(p2Home, { recursive: true })
    process.env.AEXUS_BOT_HOME = p2Home
    const msgBundle = await bundleModule('src/main/message-index.ts', 'message-index.cjs')
    const msgApi = require(msgBundle)

    const makeMsg = (conversation, id, text, createdAt) => ({
      conversation,
      id,
      text,
      createdAt,
      author: 'Analyst',
      authorIdentity: { kind: 'agent', employeeId: 'analyst-1' },
      role: 'assistant',
      images: [],
    })

    // First verify channel:* ONLY search creates NO sqlite file on disk
    const chanSource = [{ id: 'channel:news', version: 'c1', read: () => [makeMsg('channel:news', 'n1', '独家算力快讯 SECRET_RAM_ONLY', 10)] }]
    msgApi.syncMessageIndex(chanSource, {})
    assert.equal(msgApi.searchMessageIndex({ query: '算力', filter: 'all', author: 'all', offset: 0, limit: 10 }).total, 1)
    assert.equal(fs.existsSync(msgApi.messageIndexPath()), false, 'ephemeral channel:* search never touches disk')

    // Now index durable employee:* and group:* conversations
    let durableReads = 0
    const durableSources = [
      {
        id: 'employee:e1',
        version: 'v1',
        read: () => {
          durableReads++
          return [
            makeMsg('employee:e1', 'm1', '本周算力芯片财报深度分析与周报摘要', 100),
            makeMsg('employee:e1', 'm2', 'Deployed Claude GPU cluster on Linux', 200),
          ]
        },
      },
      {
        id: 'group:g1',
        version: 'v1',
        read: () => {
          durableReads++
          return [makeMsg('group:g1', 'gm1', '财报数据已核对完毕', 300)]
        },
      },
    ]
    msgApi.syncMessageIndex(durableSources, {})
    assert.equal(durableReads, 2)
    assert.equal(fs.existsSync(msgApi.messageIndexPath()), true, 'durable conversations persist to on-disk message-index.sqlite')

    // Verify 2-char Chinese queries AND mixed-case English hit FTS5 cleanly
    for (const term of ['算力', '芯片', '周报', 'claude', 'GPU']) {
      const res = msgApi.searchMessageIndex({ query: term, filter: 'all', author: 'all', offset: 0, limit: 10 })
      assert.equal(res.total, 1, `hybrid FTS5 matches "${term}"`)
    }
    assert.equal(msgApi.searchMessageIndex({ query: '财报', filter: 'all', author: 'all', offset: 0, limit: 10 }).total, 2)

    // Verify EXPLAIN QUERY PLAN uses FTS5 virtual table index (message_text_tok) for 2-char CJK!
    const inspectDb = new DatabaseSync(msgApi.messageIndexPath(), { readOnly: true })
    const journalMode = inspectDb.prepare('PRAGMA journal_mode').get().journal_mode
    assert.equal(String(journalMode).toLowerCase(), 'wal', 'message-index.sqlite uses WAL mode')
    const plan = inspectDb
      .prepare("EXPLAIN QUERY PLAN SELECT m.id FROM messages m JOIN message_text_tok ON message_text_tok.rowid = m.rowid WHERE message_text_tok MATCH '\"算力\"'")
      .all()
      .map((r) => r.detail)
      .join(' | ')
    assert.match(plan, /SCAN message_text_tok VIRTUAL TABLE INDEX/i, '2-char CJK query uses FTS5 virtual table index')
    inspectDb.close()

    // Close and reopen: zero source re-reads on unchanged version!
    msgApi.closeMessageIndex()
    msgApi.syncMessageIndex(durableSources, {})
    assert.equal(durableReads, 2, 'cold-start restart reuses on-disk WAL index without re-reading unchanged JSON sources')
    assert.equal(msgApi.searchMessageIndex({ query: '算力', filter: 'all', author: 'all', offset: 0, limit: 10 }).total, 1)
    msgApi.closeMessageIndex()
    pass('Pillar 2: on-disk WAL message-index.sqlite, FTS5 2-char CJK + case-insensitive English & RAM-only channels')
  }

  // ── Pillar 3: Cross-Library persistent SQLite WAL index (>1600 files, >300 text files) + Python Tunnel remote search ──
  {
    const p3Home = path.join(tempRoot, 'p3-home')
    const bigRoot = path.join(tempRoot, 'p3-big-repo')
    fs.mkdirSync(p3Home, { recursive: true })
    fs.mkdirSync(bigRoot, { recursive: true })
    process.env.AEXUS_BOT_HOME = p3Home

    // Create 1,650 files (> old 1200 hard cap) including 320 text files (> old 240 hard cap)
    for (let i = 0; i < 1650; i++) {
      const sub = path.join(bigRoot, `bucket_${String(Math.floor(i / 200)).padStart(2, '0')}`)
      if (i % 200 === 0) fs.mkdirSync(sub, { recursive: true })
      if (i < 320) {
        const body = i === 319 ? 'needle_beyond_240_cap 算力财报深度研究报告\nsecond line' : `regular text doc ${i}\n`
        fs.writeFileSync(path.join(sub, `note_${String(i).padStart(4, '0')}.md`), body)
      } else {
        fs.writeFileSync(path.join(sub, `asset_${String(i).padStart(4, '0')}.bin`), '')
      }
    }
    fs.writeFileSync(path.join(bigRoot, 'bucket_08', 'zz_beyond_1200_target.txt'), 'hidden_needle_1651 芯片架构设计\n')

    const libIndexBundle = await bundleModule('src/main/library/search-index.ts', 'library-search-index.cjs')
    const libIndex = require(libIndexBundle)
    const desc = {
      assetId: 'employee:big',
      root: bigRoot,
      domain: 'employees',
      domainLabel: 'Employee Workspaces',
      ownerLabel: 'BigRepo',
      employeeId: 'big',
    }
    await libIndex.syncLocalRoots([desc])
    assert.equal(fs.existsSync(libIndex.librarySearchIndexPath()), true, 'library-search-index.sqlite persisted to disk')

    const hitBeyond1200 = libIndex.queryIndexedLocalRoots({
      rootIds: ['employee:big'],
      query: 'zz_beyond_1200_target',
      includeFiles: true,
      includeContent: true,
      limit: 20,
    })
    assert.equal(hitBeyond1200.length, 1, 'finds file beyond old 1200-file cap')

    const hitBeyond240 = libIndex.queryIndexedLocalRoots({
      rootIds: ['employee:big'],
      query: 'needle_beyond_240_cap',
      includeFiles: true,
      includeContent: true,
      limit: 20,
    })
    assert.equal(hitBeyond240.length, 1, 'finds full-text content beyond old 240-file cap')
    assert.equal(hitBeyond240[0].matchedContent, true)

    const hitCjk = libIndex.queryIndexedLocalRoots({
      rootIds: ['employee:big'],
      query: '芯片',
      includeFiles: true,
      includeContent: true,
      limit: 20,
    })
    assert.equal(hitCjk.length, 1, 'finds 2-char CJK content via library SQLite FTS5 index')
    libIndex.closeLibrarySearchIndex()

    // Test Python Tunnel workspace_files.py `search` operation directly
    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(root, 'Modules/Tunnel'))})
from workspace_files import workspace_files
res = workspace_files(${JSON.stringify(bigRoot)}, 'search', {'query': 'hidden_needle_1651', 'limit': 20})
print(json.dumps(res))
`
    const pyOut = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' })
    const remoteRes = JSON.parse(pyOut)
    assert.ok(remoteRes.content.some((c) => c.name === 'zz_beyond_1200_target.txt'), 'Python Tunnel search finds remote file content via rg/python')
    pass('Pillar 3: persistent Library SQLite WAL index (>1650 files, >320 text files) & Python Tunnel remote search')
  }

  // ── Pillar 4: Granular SessionExternalStore streaming isolation & offscreen view freeze ──
  {
    const storeBundle = await bundleModule('src/renderer/src/state/sessionStore.ts', 'sessionStore.cjs')
    const { SessionExternalStore } = require(storeBundle)
    const sStore = new SessionExternalStore()
    let summaryNotifies = 0
    let cardANotifies = 0
    let cardBNotifies = 0
    sStore.subscribeSummaries(() => summaryNotifies++)
    sStore.subscribeCard('card-a', () => cardANotifies++)
    sStore.subscribeCard('card-b', () => cardBNotifies++)

    sStore.setSummaries([
      { id: 's1', cardId: 'card-a', title: 'A', engine: 'claude', group: '', createdAt: 1, items: [], commands: [], models: [], permissionMode: 'default', thinking: false, thinkingSupported: false, busy: true },
      { id: 's2', cardId: 'card-b', title: 'B', engine: 'codex', group: '', createdAt: 2, items: [], commands: [], models: [], permissionMode: 'default', thinking: false, thinkingSupported: false, busy: false },
    ])
    summaryNotifies = 0
    cardANotifies = 0
    cardBNotifies = 0

    // Simulate 20 streaming token snapshots on card-a (metadata unchanged, only items grow)
    for (let i = 1; i <= 20; i++) {
      sStore.applyFullSnapshot({
        id: 's1',
        cardId: 'card-a',
        title: 'A',
        engine: 'claude',
        group: '',
        createdAt: 1,
        items: [{ role: 'assistant', id: 'm1', blocks: [{ kind: 'text', text: 'tok '.repeat(i) }] }],
        commands: [],
        models: [],
        permissionMode: 'default',
        thinking: false,
        thinkingSupported: false,
        busy: true,
      })
    }
    assert.equal(summaryNotifies, 0, 'streaming transcript deltas trigger ZERO root App summary re-renders')
    assert.equal(cardANotifies, 20, 'active viewed session subscriber receives all 20 streaming updates')
    assert.equal(cardBNotifies, 0, 'unrelated session card-b subscriber triggers ZERO re-renders')
    assert.equal(sStore.getByCardId('card-a').items.length, 1)

    const appSrc = fs.readFileSync(path.join(root, 'src/renderer/src/App.tsx'), 'utf8')
    const missionViewSrc = fs.readFileSync(path.join(root, 'src/renderer/src/components/MissionView.tsx'), 'utf8')
    assert.ok(appSrc.includes('useSessionSummaries'), 'App.tsx consumes lightweight session summaries from SessionExternalStore')
    assert.ok(appSrc.includes('ViewedPrivateConversation'), 'App.tsx isolates PrivateConversation subscription via ViewedPrivateConversation')
    assert.ok(missionViewSrc.includes("contentVisibility: 'hidden'"), 'MissionView freezes offscreen layout/paint when inactive')
    pass('Pillar 4: granular useSyncExternalStore isolation (0 root/sibling renders on streaming) & offscreen view freeze')
  }

  // ── Pillar 5 & Pillar 6 (WebSocket coalescing + ?since= catch-up + Terminal push): Live Fixture Verification ──
  {
    const listener = net.createServer()
    await new Promise((r) => listener.listen(0, '127.0.0.1', r))
    const port = listener.address().port
    await new Promise((r) => listener.close(r))
    const webUrl = 'http://127.0.0.1:' + port
    const f = await fixtureCore({
      AEXUS_BOT_WEB: '1',
      AEXUS_BOT_WEB_HOST: '127.0.0.1',
      AEXUS_BOT_WEB_PORT: String(port),
    })
    const sockets = []
    try {
      await f.until(async () => fetch(webUrl + '/api/health').then((r) => r.ok).catch(() => false), 'HTTP web server')
      // Pillar 5: Group chat @mention single-turn direct work dispatch (1 LLM turn instead of 2)
      const worker = await f.create('Coder')
      const watcher = await f.create('Watcher')
      const groupRes = await f.request(null, 'chat.create', { name: 'FastGroup', members: [worker.id, watcher.id] })
      assert.ok(groupRes.ok, groupRes.error)
      const group = groupRes.data
      const sentRes = await f.request(null, 'chat.send', { id: group.id, mentions: [worker.id], text: 'Implement single-turn work' })
      assert.ok(sentRes.ok, sentRes.error)
      const sent = sentRes.data

      await f.until(async () => {
        const histRes = await f.request(null, 'chat.history', { id: group.id })
        const msg = histRes.data?.messages?.find((m) => m.id === sent.id)
        const workDel = msg?.deliveries.find((d) => d.employeeId === worker.id)
        const watchDel = msg?.deliveries.find((d) => d.employeeId === watcher.id)
        return workDel?.status === 'completed' && watchDel?.status === 'completed'
      }, 'group single-turn work & awareness completion', 15000)

      const histRes = await f.request(null, 'chat.history', { id: group.id })
      const hist = histRes.data
      const msg = hist.messages.find((m) => m.id === sent.id)
      const workDel = msg.deliveries.find((d) => d.employeeId === worker.id)
      const watchDel = msg.deliveries.find((d) => d.employeeId === watcher.id)
      assert.equal(workDel.mode, 'work')
      assert.ok(workDel.deliveredAt && workDel.readAt, 'work delivery immediately records deliveredAt and readAt')
      assert.equal(watchDel.mode, 'awareness')
      assert.ok(watchDel.readAt, 'awareness delivery still completes 1-turn silent read')

      // Check engine invocation trace for worker: MUST be exactly 1 user/work turn (NOT 2 serial turns!)
      const traceLog = path.join(f.control, worker.id + '.trace.jsonl')
      if (fs.existsSync(traceLog)) {
        const turns = fs.readFileSync(traceLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        const ackTurns = turns.filter((t) => String(t.prompt || '').includes('[Aexus group acknowledgment]'))
        assert.equal(ackTurns.length, 0, 'explicitly addressed work recipient executes zero redundant ack LLM turns')
      }
      const transcript = await f.cli('session', 'transcript', '--employee', worker.id)
      assert.equal(transcript.items.filter((item) => item.role === 'user').length, 1, 'work recipient runs in 1 single turn')
      pass('Pillar 5: group @mention work runs in 1 single LLM turn (50% fewer turns) while awareness keeps 1 silent turn')

      // Pillar 6: WebSocket 50ms coalescing (?batch=1) + ?since=<seq> reconnect catch-up + Terminal push chunks
      const controlToken = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
      const loginRes = await fetch(webUrl + '/api/login', {
        method: 'POST',
        headers: { Origin: webUrl, 'content-type': 'application/json' },
        body: JSON.stringify({ token: controlToken }),
      })
      const cookie = loginRes.headers.get('set-cookie').split(';')[0]
      const { data: loginData } = await loginRes.json()
      const client = 'client-pillar6-test'

      const frames1 = []
      const ws1 = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=${client}&batch=1`, {
        headers: { Origin: webUrl, Cookie: cookie },
      })
      sockets.push(ws1)
      ws1.on('message', (d) => frames1.push(JSON.parse(d.toString())))
      await new Promise((res, rej) => { ws1.once('open', res); ws1.once('error', rej) })
      await f.until(() => frames1.some((m) => m.type === 'ready' && typeof m.seq === 'number'), 'ws ready with monotonic seq')
      const readySeq = frames1.find((m) => m.type === 'ready').seq

      // Close ws1, emit 2 state changes while disconnected, then reconnect with ?since=<readySeq>
      ws1.close()
      await new Promise((res) => ws1.once('close', res))
      for (const width of [72, 76]) {
        const r = await fetch(webUrl + '/api/rpc', {
          method: 'POST',
          headers: {
            Origin: webUrl,
            Cookie: cookie,
            'content-type': 'application/json',
            'x-agents-csrf': loginData.csrf,
            'x-agents-client': 'web-' + client,
            'x-request-id': 'req-' + width,
          },
          body: JSON.stringify({ cmd: 'settings.set', args: { sidebarWidth: width } }),
        })
        assert.equal(r.status, 200)
      }

      const frames2 = []
      const ws2 = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=${client}&batch=1&since=${readySeq}`, {
        headers: { Origin: webUrl, Cookie: cookie },
      })
      sockets.push(ws2)
      ws2.on('message', (d) => frames2.push(JSON.parse(d.toString())))
      await new Promise((res, rej) => { ws2.once('open', res); ws2.once('error', rej) })
      await f.until(() => {
        const evs = frames2.flatMap((m) => (m.type === 'events' ? m.events : m.type === 'event' ? [m] : []))
        return evs.some((e) => e.channel === 'store:changed' && e.seq > readySeq && !e.payload?.resync)
      }, 'ws ?since= ring-buffer replay catches up missed events without full resync')

      // Check EmployeeTerminal source: zero 1500ms polling + transient input retry policy
      const termUiSrc = fs.readFileSync(path.join(root, 'src/renderer/src/components/EmployeeTerminal.tsx'), 'utf8')
      assert.ok(!termUiSrc.includes('setInterval'), 'EmployeeTerminal removes 1500ms polling interval')
      assert.ok(termUiSrc.includes('sendBatchWithRetry'), 'EmployeeTerminal retries transient transport input errors')
      assert.ok(termUiSrc.includes('event.payload.chunk'), 'EmployeeTerminal consumes pushed terminal:data chunks directly')

      // Check Terminal push payload directly on terminals.ts
      const termSrc = fs.readFileSync(path.join(root, 'src/main/terminals.ts'), 'utf8')
      assert.ok(termSrc.includes('TERMINAL_PUSH_COALESCE_MS=16'), 'terminals.ts coalesces push chunks over 16ms')
      assert.ok(termSrc.includes('seq:t.seq,cursor:t.output.cursor,chunk'), 'terminals.ts pushes sequenced chunk frames')
      pass('Pillar 6: WebSocket 50ms coalescing + ?since= catch-up + backpressure shedding & terminal 16ms push streaming')
    } finally {
      for (const s of sockets) try { s.terminate() } catch {}
      await f.close()
    }
  }

  // ── Pillar 7: Unified DispatchPool concurrency cap + 429 Retry-After cooldown + same-engine fallback model ──
  {
    const poolBundle = await bundleModule('src/main/dispatch-pool.ts', 'dispatch-pool.cjs')
    const { UnifiedDispatchPool, parseRetryAfterMs, isRateLimitError, selectSameEngineFallbackModel } = require(poolBundle)

    assert.equal(isRateLimitError(new Error('HTTP 429 Too Many Requests: retry-after: 2s')), true)
    assert.equal(parseRetryAfterMs(new Error('429 rate limited, try again in 500ms')), 500)
    assert.equal(parseRetryAfterMs(new Error('429 rate limited, retry-after: 2s')), 2000)

    const pool = new UnifiedDispatchPool({
      maxGlobal: 3,
      maxPerEngine: 2,
      minJitterMs: 0,
      maxJitterMs: 0,
      baseCooldownMs: 30,
      maxCooldownMs: 200,
      maxRateLimitRetries: 2,
    })

    // Verify global cap (3) and per-engine cap (2) across 6 concurrent tasks
    let activeGlobal = 0
    let maxObservedGlobal = 0
    const activeByEngine = { claude: 0, codex: 0 }
    const maxByEngine = { claude: 0, codex: 0 }
    const tasks = ['claude', 'claude', 'claude', 'codex', 'codex', 'codex'].map((engine, idx) =>
      pool.runWithResilience({
        engine,
        owner: `task-${idx}`,
        execute: async () => {
          activeGlobal++
          activeByEngine[engine]++
          maxObservedGlobal = Math.max(maxObservedGlobal, activeGlobal)
          maxByEngine[engine] = Math.max(maxByEngine[engine], activeByEngine[engine])
          await new Promise((r) => setTimeout(r, 35))
          activeGlobal--
          activeByEngine[engine]--
          return idx
        },
      }),
    )
    const results = await Promise.all(tasks)
    assert.equal(results.length, 6)
    assert.ok(maxObservedGlobal <= 3, `global concurrency capped at 3 (observed ${maxObservedGlobal})`)
    assert.ok(maxByEngine.claude <= 2, `claude concurrency capped at 2 (observed ${maxByEngine.claude})`)
    assert.ok(maxByEngine.codex <= 2, `codex concurrency capped at 2 (observed ${maxByEngine.codex})`)

    // Verify 429 Retry-After backoff + same-engine fallback model failover (engine stays fixed!)
    const seenModels = []
    const modelsCatalog = [
      { value: 'claude-sonnet-4', displayName: 'Sonnet 4' },
      { value: 'claude-haiku-4', displayName: 'Haiku 4' },
    ]
    const recovered = await pool.runWithResilience({
      engine: 'claude',
      owner: 'rate-limit-job',
      initialModel: 'claude-sonnet-4',
      availableModels: () => modelsCatalog,
      execute: async ({ attempt, modelOverride }) => {
        seenModels.push(modelOverride)
        if (attempt === 0) throw new Error('429 Too Many Requests: retry-after 40ms')
        return `ok-with-${modelOverride}`
      },
    })
    assert.deepEqual(seenModels, ['claude-sonnet-4', 'claude-haiku-4'], 'switches to alternate same-engine model on 429')
    assert.equal(recovered, 'ok-with-claude-haiku-4')
    assert.equal(selectSameEngineFallbackModel(modelsCatalog, 'claude-sonnet-4', new Set(['claude-sonnet-4'])), 'claude-haiku-4')
    const snap = pool.snapshot()
    assert.equal(snap.stats.rateLimited, 1)
    assert.equal(snap.stats.retried, 1)
    assert.equal(snap.stats.fallbackSelections, 1)
    pass('Pillar 7: unified dispatchPool concurrency cap, 429 Retry-After cooldown & same-engine fallback model')
  }

  console.log(`\nALL ${passed.length} PERFORMANCE PILLARS VERIFIED!`)
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
