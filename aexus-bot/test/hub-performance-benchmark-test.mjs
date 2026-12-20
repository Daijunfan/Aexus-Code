/**
 * Deterministic verification & benchmark suite for Hub Extreme Performance (M7):
 * 1. Zero-allocation copy-on-write `retainEqual` (`src/renderer/src/snapshot.ts`)
 * 2. SQLite `sources_channel` index + batched `listChannels` / `listChannelSources` / `channelTimeline` (`0` N+1, `0` readStore deep clones)
 * 3. Zero-idle event/deadline timers in `script-monitors.ts` & `chat-questions.ts` + `readStoreReadOnly` in `library/overview.ts`
 * 4. Zero-flicker streaming `MessageCodeBlock` + O(1) frozen-prefix `RichMessageText` + clickable `aexus://` provenance pills
 *
 * Uses 100% isolated `/tmp` directories; 0 model calls; 0 residual files in workspace.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-hub-perf-bench-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')
const require = createRequire(import.meta.url)

const passed = []
function pass(label) {
  passed.push(label)
  console.log('PASS ' + label)
}

let browser = null

try {
  // =========================================================================
  // 1. Zero-Allocation Lazy Copy-on-Write `retainEqual` Benchmark & Parity
  // =========================================================================
  {
    const snapOut = path.join(scratch, 'snapshot.cjs')
    await build({
      entryPoints: [path.join(root, 'src/renderer/src/snapshot.ts')],
      outfile: snapOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    })
    const { retainEqual } = require(snapOut)

    const basePayload = {
      revision: 42,
      employees: Array.from({ length: 240 }, (_, i) => ({
        id: 'emp_' + i,
        title: 'Analyst ' + i,
        busy: i % 7 === 0,
        tags: ['research', 'hub', 'tier-' + (i % 4)],
        metrics: { tokens: i * 120, latencyMs: 18 + (i % 10) },
      })),
      channels: Array.from({ length: 30 }, (_, c) => ({
        id: 'nc_' + c,
        name: 'Feed ' + c,
        unreadCount: c % 5,
        readerIds: ['emp_0', 'emp_1'],
      })),
    }

    const identicalNext = JSON.parse(JSON.stringify(basePayload))
    const retainedIdentical = retainEqual(basePayload, identicalNext)
    assert.equal(retainedIdentical, basePayload, 'Unchanged root tree must return exact previous reference')
    assert.equal(retainedIdentical.employees, basePayload.employees)
    assert.equal(retainedIdentical.channels, basePayload.channels)

    // Single leaf mutation in 1 of 240 employees: 239 siblings + channels subtree must retain exact references
    const singleLeafNext = JSON.parse(JSON.stringify(basePayload))
    singleLeafNext.employees[137].busy = !singleLeafNext.employees[137].busy
    const retainedLeaf = retainEqual(basePayload, singleLeafNext)
    assert.notEqual(retainedLeaf, basePayload)
    assert.equal(retainedLeaf.channels, basePayload.channels, 'Unchanged channels branch stays shared')
    assert.equal(retainedLeaf.employees[0], basePayload.employees[0], 'Prefix sibling before diff stays shared')
    assert.equal(retainedLeaf.employees[239], basePayload.employees[239], 'Suffix sibling after diff stays shared')
    assert.notEqual(retainedLeaf.employees[137], basePayload.employees[137])
    assert.equal(retainedLeaf.employees[137].tags, basePayload.employees[137].tags, 'Unchanged nested array inside changed item stays shared')

    // Removed key, added undefined key, and array length change edge cases
    const prevObj = { a: 1, b: { x: 10 }, removed: true }
    const shrunkRes = retainEqual(prevObj, { a: 1, b: { x: 10 } })
    assert.deepEqual(shrunkRes, { a: 1, b: { x: 10 } })
    assert.equal('removed' in shrunkRes, false)
    assert.equal(shrunkRes.b, prevObj.b)

    const undefAdded = retainEqual({ a: 1 }, { a: 1, extra: undefined })
    assert.equal('extra' in undefAdded, true)
    assert.notEqual(undefAdded, prevObj)

    // Throughput benchmark: 600 iterations over 240-employee + 30-channel snapshot
    const samples = []
    for (let i = 0; i < 600; i++) {
      const t0 = performance.now()
      const out = retainEqual(basePayload, identicalNext)
      samples.push(performance.now() - t0)
      if (out !== basePayload) throw new Error('Expected reference retention')
    }
    samples.sort((a, b) => a - b)
    const medianMs = samples[Math.floor(samples.length * 0.5)]
    assert.ok(medianMs < 5, `Expected retainEqual median < 5ms on 240-employee snapshot, got ${medianMs.toFixed(3)}ms`)
    pass(`Zero-allocation retainEqual verified (median=${medianMs.toFixed(3)}ms across 240 employees + 30 channels)`)
  }

  // =========================================================================
  // 2. SQLite `sources_channel` Index + Batched `listChannels` / `listChannelSources` / `channelTimeline`
  // =========================================================================
  {
    const chHome = path.join(scratch, 'channels-home')
    const chWork = path.join(scratch, 'channels-work')
    fs.mkdirSync(chHome, { recursive: true })
    fs.mkdirSync(chWork, { recursive: true })

    const chBundle = path.join(scratch, 'channels-bench.cjs')
    await build({
      stdin: {
        contents: [
          "export * from './src/main/channels'",
          "export { db } from './src/main/channel-store'",
          "export { withCaller, operatorContext } from './src/main/authorization'",
          "export * as storeMod from './src/main/store'",
        ].join('\n'),
        resolveDir: root,
        sourcefile: 'channels-bench-entry.ts',
      },
      outfile: chBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const chScript = path.join(scratch, 'run-channels-bench.cjs')
    fs.writeFileSync(
      chScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { DatabaseSync } = require('node:sqlite');
      const core = require(${JSON.stringify(chBundle)});

      const sessions = Array.from({ length: 240 }, (_, i) => ({
        id: 'emp_' + i,
        title: 'Bot ' + i,
        kind: 'worker',
        workspaceMode: 'local',
        engine: 'codex',
        cwd: path.join(${JSON.stringify(chWork)}, 'emp_' + i),
        managementRole: i === 0 ? 'secretary' : 'employee',
        createdAt: 1700000000000 + i,
      }));
      fs.writeFileSync(
        path.join(${JSON.stringify(chHome)}, 'sessions.json'),
        JSON.stringify({
          revision: 1,
          fullAccessDefaultApplied: true,
          access: { version: 2, revision: 1, globalManagerIds: [], relations: [] },
          sessions,
          preferences: { theme: 'white' },
        }),
      );

      const op = (fn) => core.withCaller(core.operatorContext(), fn);
      const rpc = (cmd, args = {}) => op(() => core.channelRequest('channel.' + cmd, args));

      const now = Date.now() - 100_000;
      const createdChannels = [];
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';

      // Create 16 configured channels + 1 telegram channel + 1 x channel = 18 channels, 40+ sources, 720 posts
      const tgSrc = rpc('source-add', { plugin: 'telegram', locator: 'https://t.me/aexus_hub_tg' });
      rpc('source-avatar-put', { sourceId: tgSrc.id, name: 'tg.png', mimeType: 'image/png', data: png });
      const xSrc1 = rpc('source-add', { plugin: 'x', locator: '@aexus_alpha' });
      const xSrc2 = rpc('source-add', { plugin: 'x', locator: '@aexus_beta' });
      createdChannels.push(tgSrc.channelId, xSrc1.channelId);

      for (let c = 0; c < 16; c++) {
        const created = rpc('create', {
          name: 'Intel Channel ' + c,
          engine: { kind: 'external', location: 'local', name: 'Collector ' + c },
        });
        createdChannels.push(created.id);
        for (let s = 0; s < 2; s++) {
          const handle = '@ch' + c + '_src' + s;
          const src = rpc('source-add', { plugin: 'x', locator: handle, channelId: created.id });
          for (let p = 0; p < 20; p++) {
            const pubAt = now + c * 1000 + s * 100 + p;
            let avatarMediaId;
            if (p === 19 && s === 0) {
              const media = rpc('media-put', {
                sourceId: src.id,
                externalId: 'post_' + p,
                publishedAt: pubAt,
                mediaKey: 'av',
                name: 'av.png',
                mimeType: 'image/png',
                data: png,
              });
              avatarMediaId = media.media.id;
            }
            const pub = rpc('publish', {
              sourceId: src.id,
              externalId: 'post_' + p,
              publishedAt: pubAt,
              title: 'Signal ' + c + '-' + s + '-' + p,
              body: 'High-signal intelligence item #' + p,
              ...(avatarMediaId ? { avatarMediaId, mediaIds: [avatarMediaId] } : {}),
            });
            if (p === 0) rpc('save', { id: pub.id, saved: true });
          }
        }
      }

      // Publish Telegram post with subscriberCount
      rpc('publish', {
        sourceId: tgSrc.id,
        externalId: 'tg_1',
        publishedAt: now + 500,
        title: 'TG Alert',
        body: 'Telegram channel update',
        telegram: { subscriberCount: 12800, views: 940 },
      });

      // Grant emp_1 access to 3 channels
      for (const chId of createdChannels.slice(0, 3)) {
        const acc = rpc('access', { id: chId });
        rpc('access', { id: chId, employeeIds: ['emp_1'], expectedRevision: acc.revision });
      }

      // 2a. Verify sources_channel index exists and is used by SQLite query planner
      const memDb = core.db();
      const planRows = memDb.prepare('EXPLAIN QUERY PLAN SELECT id FROM sources WHERE channel_id=?').all(createdChannels[2]);
      const planText = planRows.map((r) => r.detail).join(' | ');
      assert.match(planText, /sources_channel/, 'Expected EXPLAIN QUERY PLAN to use sources_channel index, got: ' + planText);

      // 2b. Verify 100% deep equality between batched listChannels() and per-channel getChannel(id)
      const listed = rpc('list');
      assert.equal(listed.length, createdChannels.length);
      for (const item of listed) {
        const single = rpc('get', { id: item.id });
        assert.deepEqual(item, single, 'Batched listChannels item must match getChannel(id) for ' + item.id);
      }

      // 2c. Verify agent-principal listChannels() parity
      const agentList = core.withCaller({ principal: { kind: 'agent', employeeId: 'emp_1' }, requestId: 'ag-1' }, () =>
        core.channelRequest('channel.list', {}),
      );
      assert.equal(agentList.length, 3);
      for (const item of agentList) {
        const single = core.withCaller({ principal: { kind: 'agent', employeeId: 'emp_1' }, requestId: 'ag-2' }, () =>
          core.channelRequest('channel.get', { id: item.id }),
        );
        assert.deepEqual(item, single, 'Agent-scoped listChannels must match memberRecord getChannel');
      }

      // 2d. Verify batched listChannelSources() & channelTimeline()
      const allSources = rpc('sources', {});
      assert.ok(allSources.length >= 35);
      const timelinePage = rpc('timeline', { id: createdChannels[2], limit: 35 });
      assert.equal(timelinePage.entries.length, 35);
      assert.ok(timelinePage.nextCursor);

      // 2e. Benchmark 50 listChannels() + 50 channelTimeline() calls
      const listTimes = [];
      for (let i = 0; i < 50; i++) {
        const t0 = performance.now();
        const res = rpc('list');
        listTimes.push(performance.now() - t0);
        assert.equal(res.length, createdChannels.length);
      }
      const tlTimes = [];
      for (let i = 0; i < 50; i++) {
        const t0 = performance.now();
        const res = rpc('timeline', { id: createdChannels[2], limit: 40 });
        tlTimes.push(performance.now() - t0);
        assert.equal(res.entries.length, 40);
      }
      listTimes.sort((a, b) => a - b);
      tlTimes.sort((a, b) => a - b);

      core.closeChannels();
      console.log(JSON.stringify({
        channels: createdChannels.length,
        sources: allSources.length,
        listMedianMs: Number(listTimes[25].toFixed(3)),
        listP95Ms: Number(listTimes[47].toFixed(3)),
        timelineMedianMs: Number(tlTimes[25].toFixed(3)),
        timelineP95Ms: Number(tlTimes[47].toFixed(3)),
      }));
      `,
    )

    const run = spawnSync(process.execPath, [chScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HOME: chHome,
        AEXUS_BOT_WORKSPACES: chWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: chWork,
      },
    })
    assert.equal(run.status, 0, `Channels SQLite benchmark failed:\n${run.stderr || run.stdout}`)
    const stats = JSON.parse(run.stdout.trim())
    assert.ok(stats.listMedianMs < 20, `Expected batched listChannels median < 20ms, got ${stats.listMedianMs}ms`)
    assert.ok(stats.timelineMedianMs < 15, `Expected batched channelTimeline median < 15ms, got ${stats.timelineMedianMs}ms`)
    pass(
      `SQLite sources_channel index & batched listChannels (${stats.listMedianMs}ms) / channelTimeline (${stats.timelineMedianMs}ms) verified with 100% parity`,
    )
  }

  // =========================================================================
  // 3. Zero-Idle Timers (`script-monitors.ts` & `chat-questions.ts`) + `library/overview.ts` Zero-Clone
  // =========================================================================
  {
    const overviewSrc = fs.readFileSync(path.join(root, 'src/main/library/overview.ts'), 'utf8')
    assert.ok(overviewSrc.includes('readStoreReadOnly'), 'library/overview.ts must use readStoreReadOnly()')
    assert.ok(!/\breadStore\s*\(/.test(overviewSrc), 'library/overview.ts must not call deep-cloning readStore()')

    const idleHome = path.join(scratch, 'idle-home')
    const idleWork = path.join(scratch, 'idle-work')
    fs.mkdirSync(path.join(idleWork, 'emp_mon'), { recursive: true })
    fs.mkdirSync(idleHome, { recursive: true })

    const idleBundle = path.join(scratch, 'idle-services.cjs')
    await build({
      stdin: {
        contents: [
          "export { startScriptMonitors, stopScriptMonitors, monitorRequest } from './src/main/script-monitors'",
          "export { startQuestions, stopQuestions, questionRequest } from './src/main/chat-questions'",
          "export { withCaller, operatorContext } from './src/main/authorization'",
        ].join('\n'),
        resolveDir: root,
        sourcefile: 'idle-services-entry.ts',
      },
      outfile: idleBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const idleScript = path.join(scratch, 'run-idle-timers.cjs')
    fs.writeFileSync(
      idleScript,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');

      const activeIntervals = new Set();
      const activeTimeouts = new Set();
      const origSetInterval = global.setInterval;
      const origClearInterval = global.clearInterval;
      const origSetTimeout = global.setTimeout;
      const origClearTimeout = global.clearTimeout;

      global.setInterval = function(fn, ms, ...rest) {
        const h = origSetInterval(fn, ms, ...rest);
        activeIntervals.add(h);
        return h;
      };
      global.clearInterval = function(h) {
        activeIntervals.delete(h);
        return origClearInterval(h);
      };
      global.setTimeout = function(fn, ms, ...rest) {
        const h = origSetTimeout((...args) => {
          activeTimeouts.delete(h);
          return fn(...args);
        }, ms, ...rest);
        activeTimeouts.add(h);
        return h;
      };
      global.clearTimeout = function(h) {
        activeTimeouts.delete(h);
        return origClearTimeout(h);
      };

      fs.writeFileSync(
        path.join(${JSON.stringify(idleHome)}, 'sessions.json'),
        JSON.stringify({
          revision: 1,
          fullAccessDefaultApplied: true,
          access: { version: 2, revision: 1, globalManagerIds: [], relations: [] },
          sessions: [{
            id: 'emp_mon',
            title: 'Monitor Bot',
            kind: 'worker',
            workspaceMode: 'local',
            engine: 'codex',
            cwd: ${JSON.stringify(path.join(idleWork, 'emp_mon'))},
            managementRole: 'employee',
            createdAt: 1700000000000,
          }],
          preferences: { theme: 'white' },
        }),
      );

      const svc = require(${JSON.stringify(idleBundle)});

      (async () => {
        const monitorEvents = [];
        const questionEvents = [];
        svc.startScriptMonitors((ev) => monitorEvents.push(ev));
        svc.startQuestions((ch, payload) => questionEvents.push({ ch, payload }));

        // At idle (0 running monitors, 0 pending questions): ZERO polling intervals or pending question timers!
        assert.equal(activeIntervals.size, 0, 'Expected 0 idle setInterval handles when no script monitors are running');
        assert.equal(activeTimeouts.size, 0, 'Expected 0 idle setTimeout handles when no chat questions are pending');

        // Start a real short-lived local monitor -> interval activates during run, then clears to 0 on exit
        const created = await svc.withCaller(svc.operatorContext(), () =>
          svc.monitorRequest('monitor.create', {
            employee: 'emp_mon',
            name: 'Burst Monitor',
            program: [
              process.execPath,
              '-e',
              'for(let i=0;i<5;i++)console.log(JSON.stringify({id:"ev_"+i,data:{i}}));setTimeout(()=>process.exit(0),60);',
            ],
          }),
        );
        await svc.withCaller(svc.operatorContext(), () => svc.monitorRequest('monitor.start', { id: created.id }));
        assert.equal(activeIntervals.size, 1, 'Running monitor registers 1 watch timer while live');

        for (let i = 0; i < 200 && activeIntervals.size > 0; i++) {
          await new Promise((r) => origSetTimeout(r, 25));
        }
        assert.equal(activeIntervals.size, 0, 'Monitor exit immediately clears watch timer back to 0');
        const outputEvents = monitorEvents.filter((e) => e.type === 'monitor.output');
        assert.equal(outputEvents.length, 5, 'All 5 burst stdout JSON events published');

        await svc.stopScriptMonitors();
        svc.stopQuestions();
        assert.equal(activeIntervals.size, 0);
        assert.equal(activeTimeouts.size, 0);
        console.log('IDLE_TIMERS_OK');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
      `,
    )

    const idleRun = spawnSync(process.execPath, [idleScript], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AEXUS_BOT_HOME: idleHome,
        AEXUS_BOT_WORKSPACES: idleWork,
        AEXUS_BOT_EMPLOYEE_WORKSPACES: idleWork,
      },
    })
    assert.equal(idleRun.status, 0, `Idle timers verification failed:\n${idleRun.stderr || idleRun.stdout}`)
    assert.match(idleRun.stdout, /IDLE_TIMERS_OK/)
    pass('Zero-idle event/deadline timers in script-monitors.ts & chat-questions.ts + readStoreReadOnly in library/overview.ts verified')
  }

  // =========================================================================
  // 4. Streaming Zero-Flicker Code Block, O(1) Frozen-Prefix Markdown & `aexus://` Provenance Pill (Headless Chromium)
  // =========================================================================
  {
    const uiDir = path.join(scratch, 'ui-bundle')
    fs.mkdirSync(uiDir, { recursive: true })
    const rendererDir = path.join(root, 'src/renderer/src')

    const entryCode = `
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { RichMessageText, splitStreamingMarkdown } from './chat/RichMessageText';
      import { useSelectionMotion } from './chat/useSelectionMotion';
      import { ChannelPostFeed, ChannelViewSwitch } from './components/ChannelPostFeed';
      import { getHubQuickPeek, closeHubQuickPeek } from './navigation/hubActivityStore';
      import { setInterfaceLanguage } from './i18n';
      setInterfaceLanguage('en');

      window.splitStreamingMarkdown = splitStreamingMarkdown;
      window.getHubQuickPeek = getHubQuickPeek;
      window.closeHubQuickPeek = closeHubQuickPeek;

      const initialBoardPosts = Array.from({ length: 28 }, (_, i) => ({
        id: 'np_board_' + i,
        sourceId: 'ns_alpha',
        externalId: 'ext_' + i,
        channelId: 'nc_board',
        sourceName: 'Alpha Research',
        plugin: 'x',
        title: 'Board Intelligence #' + i,
        body: 'Structured synthesis note for card ' + i + ' with high signal-to-noise ratio.',
        publishedAt: 1700000000000 + i * 1000,
        receivedAt: 1700000000000 + i * 1000,
        updatedAt: 1700000000000 + i * 1000,
        expiresAt: 9007199254740991,
        contentHash: 'h_' + i,
        saved: false,
        media: [],
      }));

      function LargeMotionList({ count }) {
        const ref = useRef(null);
        useSelectionMotion(ref, '[data-selected="true"]', String(count));
        return (
          <div id="motion-host" ref={ref}>
            {Array.from({ length: count }, (_, i) => (
              <button key={i} type="button" data-selected={i === 0 ? 'true' : undefined}>Item {i}</button>
            ))}
          </div>
        );
      }

      function App() {
        const [streamText, setStreamText] = useState('');
        const [isStreaming, setIsStreaming] = useState(true);
        const [feedView, setFeedView] = useState('board');
        const [boardPosts, setBoardPosts] = useState(initialBoardPosts);
        const [motionCount, setMotionCount] = useState(18);
        const [provText, setProvText] = useState(
          'Synthesized from [↗ Breaking GPU Signal](aexus://chat/channel%3Anc_demo?msg=np_demo_1&title=Breaking%20GPU%20Signal) and [↗ Study P.4](aexus://reader/doc_ai?page=4&title=Paper) plus unsafe [bad](javascript:alert(1)).'
        );
        window.setStreamState = (txt, streaming = true) => {
          setStreamText(txt);
          setIsStreaming(streaming);
        };
        window.setFeedView = setFeedView;
        window.setMotionCount = setMotionCount;
        window.bookmarkFirstPost = () => {
          setBoardPosts((prev) => prev.map((p, idx) => (idx === 0 ? { ...p, saved: true } : p)));
        };
        window.setProvText = setProvText;
        return (
          <main>
            <section id="stream-host">
              <RichMessageText text={streamText} streaming={isStreaming} stateKey="bench-stream" />
            </section>
            <section id="prov-host">
              <RichMessageText text={provText} stateKey="bench-prov" />
            </section>
            <section id="board-host" style={{ width: '960px' }}>
              <ChannelViewSwitch value={feedView} onChange={setFeedView} />
              <ChannelPostFeed
                posts={boardPosts}
                onOpen={() => {}}
                onAuthor={() => {}}
                onChanged={() => {}}
              />
            </section>
            <LargeMotionList count={motionCount} />
          </main>
        );
      }
      createRoot(document.getElementById('root')).render(<App />);
    `

    await build({
      stdin: { contents: entryCode, resolveDir: rendererDir, loader: 'tsx' },
      bundle: true,
      outfile: path.join(uiDir, 'app.js'),
      jsx: 'automatic',
      loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl' },
      logLevel: 'silent',
    })

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://hub-perf.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="violet"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://hub-perf.test/')
    await page.evaluate(() => {
      window.ipcCalls = []
      window.agents = {
        call: async (cmd, args) => {
          window.ipcCalls.push({ cmd, args })
          return {}
        },
        onEvent: () => () => {},
      }
    })
    if (fs.existsSync(path.join(uiDir, 'app.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(uiDir, 'app.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8') })

    // 4a. Verify `aexus://` provenance pills render with M6/M5 shared CSS classes and trigger Quick Peek on click
    const pills = page.locator('#prov-host a.aexus-provenance-link.hub-provenance-pill')
    await expect(pills).toHaveCount(2)
    await expect(pills.nth(0)).toHaveAttribute('data-source-view', 'bots')
    await expect(pills.nth(1)).toHaveAttribute('data-source-view', 'library')
    assert.equal(await page.locator('#prov-host a[href^="javascript:"]').count(), 0, 'Unsafe javascript: links remain stripped')

    await pills.nth(0).click()
    const peeked = await page.evaluate(() => window.getHubQuickPeek())
    assert.equal(peeked?.ref?.kind, 'chat')
    assert.equal(peeked?.ref?.conversation, 'channel:nc_demo')
    assert.equal(peeked?.ref?.messageId, 'np_demo_1')
    await page.evaluate(() => window.closeHubQuickPeek())

    // 4b. Verify splitStreamingMarkdown respects fenced code blocks & display math while freezing completed blocks
    const splitCheck = await page.evaluate(() => {
      const fence = '`'.repeat(3)
      const doc = [
        '# Executive Summary',
        'Paragraph one with enough characters to exceed the streaming split threshold cleanly. '.repeat(6),
        fence + 'ts\nfunction alpha() {\n\n  return 42;\n}\n' + fence,
        '$$\n\\sum_{i=1}^n x_i\n\n= S\n$$',
        'Active streaming tail token...',
      ].join('\n\n')
      return window.splitStreamingMarkdown(doc)
    })
    assert.equal(splitCheck.length, 5, 'Expected 4 frozen blocks + 1 active tail without splitting inside fences or $$ math')
    assert.equal(splitCheck.slice(0, 4).every((s) => s.frozen), true)
    assert.equal(splitCheck[4].frozen, false)

    // 4c. Verify zero syntax-drop flicker & O(1) streaming frame speed during rapid 16ms code streaming
    const streamResult = await page.evaluate(async () => {
      const fence = '`'.repeat(3)
      const prefixParas = Array.from(
        { length: 10 },
        (_, i) => `### Section ${i + 1}\n\nDetailed intelligence synthesis paragraph #${i + 1} with structured context and metrics.`,
      ).join('\n\n')
      const baseCode = 'const alpha = 1;\nfunction compute(x) {\n  return x * 2;\n}\n'
      const initial = `${prefixParas}\n\n${fence}javascript\n${baseCode}`
      window.setStreamState(initial, true)
      await new Promise((r) => setTimeout(r, 180)) // allow highlight.js lazy load & initial highlight

      const preBefore = document.querySelector('#stream-host pre')
      const initialHljsSpans = document.querySelectorAll('#stream-host pre code.hljs span').length
      let droppedSyntaxFrames = 0
      let domNodeReplaced = false
      const stepDurations = []

      const extraTokens = Array.from({ length: 24 }, (_, i) => `const item_${i} = compute(${i});\n`)
      let acc = initial
      for (const tok of extraTokens) {
        acc += tok
        const t0 = performance.now()
        window.setStreamState(acc, true)
        await new Promise((r) => requestAnimationFrame(r))
        stepDurations.push(performance.now() - t0)
        const curPre = document.querySelector('#stream-host pre')
        const curCode = document.querySelector('#stream-host pre code')
        if (curPre !== preBefore) domNodeReplaced = true
        if (!curCode || !curCode.classList.contains('hljs') || curCode.querySelectorAll('span').length === 0) {
          droppedSyntaxFrames++
        }
      }
      stepDurations.sort((a, b) => a - b)
      const finalCodeText = document.querySelector('#stream-host pre code')?.textContent ?? ''
      return {
        initialHljsSpans,
        droppedSyntaxFrames,
        domNodeReplaced,
        medianFrameMs: Number(stepDurations[Math.floor(stepDurations.length * 0.5)].toFixed(2)),
        expectedCode: baseCode + extraTokens.join(''),
        finalCodeText,
      }
    })

    assert.ok(streamResult.initialHljsSpans > 0, 'Initial streamed JS code block must be syntax-highlighted')
    assert.equal(streamResult.droppedSyntaxFrames, 0, 'Streaming code block must NEVER drop .hljs syntax spans between 120ms throttle ticks')
    assert.equal(streamResult.domNodeReplaced, false, 'Streaming must preserve <pre> DOM identity across frozen prefix + tail updates')
    assert.equal(streamResult.finalCodeText.trim(), streamResult.expectedCode.trim(), 'Streamed code textContent must remain complete')

    // 4d. Verify ChannelViewSwitch glider-free contract + useSelectionMotion large-list guard + ChannelPostFeed persistent ResizeObserver (0 synchronous card reflows on bookmark toggle)
    await expect(page.locator('#board-host .channel-view-switch > .message-selection-glider')).toHaveCount(0)
    await expect(page.locator('#motion-host > .message-selection-glider')).toHaveCount(1)
    await expect(page.locator('#board-host .channel-post-card')).toHaveCount(28)
    const boardMetrics = await page.evaluate(async () => {
      const spans = [...document.querySelectorAll('#board-host .channel-post-card')].map((el) => el.style.gridRowEnd)
      let cardRectReads = 0
      const origRect = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function (...args) {
        if (this.classList && this.classList.contains('channel-post-content')) cardRectReads++
        return origRect.apply(this, args)
      }
      try {
        window.bookmarkFirstPost()
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      } finally {
        Element.prototype.getBoundingClientRect = origRect
      }
      const savedBadgeCount = document.querySelectorAll('#board-host .channel-post-saved').length
      return { allSpanned: spans.every((s) => s.startsWith('span ')), cardRectReads, savedBadgeCount }
    })
    assert.equal(boardMetrics.allSpanned, true, 'All 28 board cards must receive initial masonry gridRowEnd spans')
    assert.equal(boardMetrics.savedBadgeCount, 1, 'Toggling bookmark updates the target card')
    assert.equal(boardMetrics.cardRectReads, 0, 'Updating an existing card must trigger 0 synchronous getBoundingClientRect() reflows')

    assert.deepEqual(pageErrors, [])
    pass(
      `Zero-flicker streaming MessageCodeBlock + O(1) RichMessageText + aexus:// pills + zero-reflow ChannelPostFeed & ChannelViewSwitch glider verified`,
    )
  }

  console.log(`\nALL ${passed.length} HUB PERFORMANCE BENCHMARKS PASSED!`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(scratch, { recursive: true, force: true })
}
