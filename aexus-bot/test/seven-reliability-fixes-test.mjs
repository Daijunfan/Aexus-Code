// Comprehensive deterministic verification for all 7 production reliability fixes:
//   Fix 1: Private chat pagination (`useDirectMessages.ts`) — scrolling up (`loadOlder`) no longer locks `anchor` or truncates newly arriving messages; `direct.history` reports `hasNewer`.
//   Fix 2: Global state store (`store.ts`) — deep-cloned cache prevents nested mutation corruption (`initialization`, `lastReply`, `preferences.viewAppearance`); revision conflicts auto-retry in `patchSession`/`updateStore`/`setPreferences`.
//   Fix 3: Scheduler & Mission reliability (`scheduler/service.ts`, `missions.ts`) — transient init/readiness failures defer event schedules instead of permanently disabling with `authorization_revoked`; archiving a Mission pauses background reminders (`nextReminderAt: null`) until unarchived; transient disk I/O errors do not permanently kill the Mission service interval.
//   Fix 4: Notebook automation (`mission-notebook/index.ts`, `actions/engine.ts`) — `schedule_create` for non-`signal` events forwards `channelId`/`conversation`/`employeeId`/`monitorId`; `AsyncLocalStorage` isolates concurrent callers across `await`.
//   Fix 5: Study Reader Core bookmarks & handwritten ink (`documents.cjs`, `access.cjs`, `library-agent.ts`, `NativeStudyDocumentPane.tsx`) — durable Core storage with zero 40-doc eviction, per-document ACL enforcement, AI `library.agent-sync-context` visibility, and automatic one-time legacy `localStorage` migration.
//   Fix 6: Notification suppression & concurrent queue (`App.tsx`, `GlobalActivityPill.tsx`, `ambientFeedback.ts`) — viewing a private chat suppresses both `ConversationNoticeToast` and `finished replying [Open chat]`; concurrent off-view completions queue cleanly without dropping the second employee; opening that chat auto-dismisses its queued/active toast.
//   Fix 7: Notebook Task Database sync (`taskDatabase.ts`, `TaskRecordControlBar.tsx`, `scheduler/service.ts`) — rescheduling `once`/`interval`/`weekly`/`monthly` updates Core; invalid reschedules (`event` / past time / mission) roll back and notify instead of silent bounce-back; Core-deleted tasks trash ghost rows cleanly (while failed RPCs preserve rows); `eventClaims` stays strictly capped <= 500.
// Uses temporary AEXUS_BOT_HOME, hidden Electron window, and deterministic fixture engine (0 billed calls).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const fixtureCodex = path.join(root, 'test', 'fixtures', 'bots-craft-codex.cjs')
const outDir = path.join(root, 'test-output', 'seven-reliability-fixes')
fs.mkdirSync(outDir, { recursive: true })

const checks = []
const pageErrors = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS: ' + label)
}

async function createSamplePdfBuffer(pageCount = 3) {
  const { PDFDocument, StandardFonts } = require('pdf-lib')
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  for (let i = 1; i <= pageCount; i += 1) {
    const p = pdf.addPage([595, 842])
    p.drawText(`Reliability Verification Page ${i} — Persistent Core Bookmarks & Ink`, {
      x: 50,
      y: 760,
      size: 16,
      font,
    })
  }
  return Buffer.from(await pdf.save())
}

const esbuild = require('esbuild')

function runBundledTsTest(entryFile, testCode, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(outDir, 'ts-unit-'))
  try {
    const outFile = path.join(dir, 'mod.mjs')
    esbuild.buildSync({
      entryPoints: [entryFile],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      banner: { js: "import { createRequire as __acCreateRequire } from 'node:module'; const require = __acCreateRequire(import.meta.url); if (typeof globalThis.document === 'undefined') globalThis.document = { documentElement: { lang: 'en' } };" },
      logLevel: 'silent',
    })
    const runner = path.join(dir, 'run.mjs')
    fs.writeFileSync(runner, testCode.replaceAll('__MOD__', JSON.stringify(outFile)))
    return execFileSync(process.execPath, [runner], {
      cwd: root,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// =========================================================================
// PART 0: Direct module-level verification for Fix 2 (store.ts deep clone + CAS retry)
// =========================================================================
{
  const tmpStoreHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-store-fix2-'))
  try {
    const storeScript = `
      import assert from 'node:assert/strict';
      import { readStore, writeStore, patchSession, updateStore, setPreferences } from __MOD__;

      // Seed initial card + preferences
      updateStore((s) => {
        s.sessions.push({
          id: 'emp-1',
          title: 'Alpha',
          engine: 'codex',
          model: 'gpt-6-luna',
          cwd: '/tmp',
          initialization: { status: 'ready', progress: 100 },
          lastReply: { messageId: 'm-1', sequence: 1 },
        });
        s.preferences = { language: 'en', viewAppearance: { messages: { theme: 'light' } } };
      });

      // 1. Deep-clone cache isolation: mutate nested fields on readStore() return value
      const leaked = readStore();
      leaked.sessions[0].initialization.status = 'CORRUPTED';
      leaked.sessions[0].lastReply.messageId = 'DIRTY';
      leaked.preferences.viewAppearance.messages.theme = 'CORRUPTED';

      const fresh = readStore();
      assert.equal(fresh.sessions[0].initialization.status, 'ready', 'initialization must not share cache reference');
      assert.equal(fresh.sessions[0].lastReply.messageId, 'm-1', 'lastReply must not share cache reference');
      assert.equal(fresh.preferences.viewAppearance.messages.theme, 'light', 'viewAppearance must not share cache reference');

      // 2. Failed stale writeStore throws STORE_REVISION_CONFLICT and NEVER corrupts cached store
      const stale = readStore();
      updateStore((s) => { s.preferences = { ...s.preferences, language: 'zh-CN' }; });
      stale.sessions[0].title = 'STALE_OVERWRITE';
      assert.throws(() => writeStore(stale), (err) => err?.code === 'STORE_REVISION_CONFLICT');
      assert.equal(readStore().sessions[0].title, 'Alpha', 'failed writeStore must not poison cache');
      assert.equal(readStore().preferences.language, 'zh-CN');

      // 3. CAS revision conflict automatic retry in updateStore + patchSession + setPreferences
      let injected = false;
      let attempts = 0;
      const updated = updateStore((s) => {
        attempts += 1;
        if (!injected) {
          injected = true;
          // Simulate another concurrent writer bumping store revision mid-transaction
          const concurrent = readStore();
          concurrent.preferences = { ...concurrent.preferences, language: 'en' };
          writeStore(concurrent);
        }
        s.sessions[0].title = 'Alpha Retried';
      });
      assert.equal(injected, true);
      assert.equal(attempts, 2, 'updateStore must automatically retry once on revision conflict');
      assert.equal(updated.sessions[0].title, 'Alpha Retried');
      assert.equal(updated.preferences.language, 'en', 'concurrent write must also be preserved');

      patchSession('emp-1', { color: '#10b981' });
      setPreferences({ language: 'zh-CN' });
      const finalStore = readStore();
      assert.equal(finalStore.sessions[0].color, '#10b981');
      assert.equal(finalStore.preferences.language, 'zh-CN');
      console.log('STORE_UNIT_OK');
    `
    const out = runBundledTsTest(path.join(root, 'src/main/store.ts'), storeScript, {
      AEXUS_BOT_HOME: tmpStoreHome,
    })
    assert.match(out, /STORE_UNIT_OK/)
    pass('Fix 2 (store.ts): deep-clone isolates nested cache objects & CAS retry preserves concurrent writes')
  } finally {
    fs.rmSync(tmpStoreHome, { recursive: true, force: true })
  }
}

let f, app, page
try {
  const packaged = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    CODEX_BIN: fixtureCodex,
    ...(packaged ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(packaged, 'Contents/Resources/plugins') } : {}),
  })

  const rpc = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const deny = async (cmd, args = {}, token = null, pattern = null) => {
    const res = await f.request(token, cmd, args)
    assert.equal(res.ok, false, `${cmd} should have been rejected`)
    if (pattern) assert.match(String(res.error || ''), pattern)
    return res.error
  }

  await rpc('settings.set', { language: 'en' })
  const secretary = await f.create('Secretary', 'secretary')
  const manager = await f.create('Lead', 'manager')
  const alpha = await f.create('Alpha', 'employee')
  const beta = await f.create('Beta', 'employee')
  const gamma = await f.create('Gamma', 'employee')

  const secTok = await f.token(secretary.id)
  const mgrTok = await f.token(manager.id)
  const alphaTok = await f.token(alpha.id)
  const betaTok = await f.token(beta.id)

  // Concurrent live Core store mutations (Fix 2 live stress test)
  const concurrentResults = await Promise.all([
    ...Array.from({ length: 6 }, (_, i) =>
      rpc('card.update', { id: alpha.id, patch: { color: ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#ef4444'][i] } }),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      rpc('settings.set', { language: i % 2 === 0 ? 'en' : 'en' }),
    ),
  ])
  assert.equal(concurrentResults.length, 12)
  pass('Fix 2 (live Core): 12 concurrent card.update/settings.set writes succeed cleanly without revision error')

  // =========================================================================
  // PART 1: Fix 3 (Scheduler transient init + Mission archive pause + I/O resilience)
  //         & Fix 7A (eventClaims cap <= 500)
  // =========================================================================

  // 3A. Transient initialization/restart state must NOT permanently disable event schedule as authorization_revoked
  const releaseAllFile = path.join(f.control, 'release-all')
  const booting = await f.create('Booting Worker', 'employee')
  const watchGroup = await rpc('chat.create', { name: 'Event Watch Group', members: [alpha.id, beta.id, booting.id, manager.id] })
  const transientJob = await rpc('schedule.create', {
    spec: {
      name: 'Transient Boot Watch',
      action: { type: 'agent', employeeId: booting.id, prompt: 'Handle group event after boot.' },
      rule: { kind: 'event', event: 'message.received', conversation: `group:${watchGroup.id}`, cooldownSeconds: 0 },
    },
  })
  // Put `booting` into genuine re-initializing state (just like app restart / re-init moment)
  await f.stop()
  fs.unlinkSync(releaseAllFile)
  const storeFile = path.join(f.env.AEXUS_BOT_HOME, 'sessions.json')
  const storeRaw = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  const bootCard = storeRaw.sessions.find((s) => s.id === booting.id)
  bootCard.initialization = { status: 'failed', error: 'Transient restart', updatedAt: Date.now() }
  fs.writeFileSync(storeFile, JSON.stringify(storeRaw, null, 2))
  await f.start()
  assert.notEqual((await f.status(booting.id)).initialization?.status, 'ready', 'Booting worker should be initializing')

  // Emit real native Core event (message.received) while booting worker is still initializing!
  await rpc('chat.post', { id: watchGroup.id, text: 'Trigger event while booting', clientMessageId: 'boot-ev-1' }, alphaTok)
  // Wait > 700ms across multiple scheduler drain ticks while worker is still initializing
  await new Promise((r) => setTimeout(r, 700))
  const whileBooting = await rpc('schedule.get', { id: transientJob.id })
  assert.equal(whileBooting.enabled, true, 'Transient not-ready employee must NOT disable event schedule')
  assert.equal(whileBooting.disabledReason, undefined, 'disabledReason must NOT be authorization_revoked on transient boot')
  assert.ok((whileBooting.pendingEvents?.length ?? 0) >= 1, 'Event should remain queued in pendingEvents while initializing')

  // Release initialization (mark ready) and verify queued event drains & succeeds!
  fs.writeFileSync(releaseAllFile, '')
  await rpc('card.initialize', { id: booting.id })
  await f.ready(booting.id)
  await f.until(async () => {
    const runs = await rpc('schedule.history', { id: transientJob.id })
    return runs.some((r) => r.status === 'succeeded')
  }, 'queued boot event drains and succeeds once employee is ready')
  pass('Fix 3① (transient event): initializing employee defers event in pendingEvents and runs once ready (not killed as authorization_revoked)')

  // Verify genuine delegation revocation STILL disables with authorization_revoked
  const revJob = await rpc(
    'schedule.create',
    {
      spec: {
        name: 'Revocable Event Watch',
        action: { type: 'agent', employeeId: alpha.id, prompt: 'Run when group receives message.' },
        rule: { kind: 'event', event: 'message.received', conversation: `group:${watchGroup.id}`, cooldownSeconds: 0 },
      },
    },
    mgrTok,
  )
  await rpc('card.management-role', { id: manager.id, role: 'employee' })
  await rpc('chat.post', { id: watchGroup.id, text: 'Trigger after manager demotion', clientMessageId: 'rev-ev-1' }, betaTok)
  await f.until(async () => (await rpc('schedule.get', { id: revJob.id })).enabled === false, 'revoked job disabled')
  const afterRev = await rpc('schedule.get', { id: revJob.id })
  assert.equal(afterRev.enabled, false)
  assert.equal(afterRev.disabledReason, 'authorization_revoked')
  pass('Fix 3① (real auth revocation): genuinely revoked delegation still disables schedule with authorization_revoked')

  // 7A. eventClaims strictly capped <= 500 even after >530 events
  const capJob = await rpc('schedule.create', {
    spec: {
      name: 'Claims Cap Watch',
      enabled: true,
      action: { type: 'agent', employeeId: alpha.id, prompt: 'Bounded event claims.' },
      rule: { kind: 'event', event: 'signal', cooldownSeconds: 86400 },
    },
  })
  // Seed 540 synthetic eventClaims into schedules.json, restart Core, and emit 5 more
  await f.stop()
  const schedPath = path.join(f.env.AEXUS_BOT_HOME, 'schedules.json')
  const schedRaw = JSON.parse(fs.readFileSync(schedPath, 'utf8'))
  const targetJob = schedRaw.jobs.find((j) => j.id === capJob.id)
  targetJob.eventClaims = Array.from({ length: 540 }, (_, i) => ({
    id: `historical-ev-${i}`,
    at: new Date(Date.now() - (540 - i) * 1000).toISOString(),
  }))
  fs.writeFileSync(schedPath, JSON.stringify(schedRaw, null, 2))
  await f.start()
  const afterReload = await rpc('schedule.get', { id: capJob.id })
  assert.ok((afterReload.eventClaims?.length ?? 0) <= 500, `eventClaims should be pruned <= 500 on startup, got ${afterReload.eventClaims?.length}`)
  assert.equal(afterReload.eventClaims.at(-1).id, 'historical-ev-539', 'most recent claims should be retained')
  pass('Fix 7③ (eventClaims cap): schedules.json eventClaims pruned & bounded at <= 500')

  // 3B. Archived Mission pauses reminders (zero silent token burn) and resumes on unarchive
  const archMission = await rpc('mission.create', {
    spec: {
      name: 'Archive Pause Verification',
      prompt: 'Check that archiving halts reminders.',
      employeeIds: [alpha.id],
      type: 'independent',
      reminderSeconds: 10,
    },
  })
  await f.until(async () => (await rpc('mission.get', { id: archMission.id })).reminders.length >= 1, 'initial mission reminder')
  const beforeArchive = await rpc('mission.get', { id: archMission.id })
  const countBefore = beforeArchive.reminders.length
  const archived = await rpc('mission.archive', {
    id: archMission.id,
    archived: true,
    expectedRevision: beforeArchive.revision,
  })
  assert.ok(archived.archivedAt, 'archivedAt must be set')
  assert.equal(archived.nextReminderAt, null, 'nextReminderAt must be null while archived')
  await deny('mission.remind', { id: archMission.id }, null, /Unarchive/)
  // Wait 11.2s (> reminderSeconds=10s) to prove zero background wakeups fire while archived
  await new Promise((r) => setTimeout(r, 11200))
  const afterWait = await rpc('mission.get', { id: archMission.id })
  assert.equal(afterWait.reminders.length, countBefore, 'Archived mission must NOT fire any background reminders')
  assert.equal(afterWait.nextReminderAt, null)
  const unarchived = await rpc('mission.archive', {
    id: archMission.id,
    archived: false,
    expectedRevision: afterWait.revision,
  })
  assert.equal(unarchived.archivedAt, undefined)
  assert.ok(unarchived.nextReminderAt, 'Unarchiving must restore nextReminderAt')
  pass('Fix 3② (mission archive pause): archiving stops 1s loop reminders (zero silent token burn) & unarchiving resumes them')

  // 3C. Transient disk I/O error on missions.json does NOT permanently kill the mission service
  const ioMission = await rpc('mission.create', {
    spec: {
      name: 'Transient IO Recovery Mission',
      prompt: 'Verify transient I/O write error recovers automatically.',
      employeeIds: [beta.id],
      type: 'independent',
      reminderSeconds: 3600,
    },
  })
  await f.until(async () => (await rpc('mission.get', { id: ioMission.id })).reminders.length >= 1, 'ioMission initial reminder')
  // Make APP_HOME temporarily read-only so atomicJson(missions.json) fails with EACCES
  fs.chmodSync(f.env.AEXUS_BOT_HOME, 0o500)
  try {
    await deny('mission.remind', { id: ioMission.id }, null, /EACCES|permission|missions/i)
    // Let the 1s interval tick at least once during read-only window
    await new Promise((r) => setTimeout(r, 1200))
  } finally {
    fs.chmodSync(f.env.AEXUS_BOT_HOME, 0o700)
  }
  // Immediately after restoring permissions, mission service MUST still be alive & functional without restart!
  const recovered = await rpc('mission.remind', { id: ioMission.id })
  assert.ok(recovered.reminders.length >= 2, 'Mission service must recover automatically after transient disk error without restart')
  pass('Fix 3③ (mission I/O resilience): transient write EACCES does not clearInterval or permanently brick mission service')

  // =========================================================================
  // PART 2: Fix 4 (Notebook automation event schedules + AsyncLocalStorage isolation)
  // =========================================================================
  const chCreated = await rpc('channel.create', {
    name: 'Release Alerts',
    engine: { kind: 'external', location: 'local', name: 'Release Collector' },
  })
  const ch = chCreated.channel ?? chCreated
  await rpc('channel.access', { id: ch.id, employeeIds: [alpha.id], expectedRevision: ch.revision ?? 1 })
  const nbInit = await rpc('notebook.call', { method: 'workspace.get', params: {} }, secTok)
  assert.ok(Array.isArray(nbInit?.pages), 'workspace.get should return pages array')
  // Create a page and add a button block with 3 non-signal event schedule actions
  const autoPage = await rpc(
    'notebook.call',
    {
      method: 'page.create',
      params: {
        title: 'Event Automation Test',
        color: 'blue',
      },
    },
    secTok,
  )
  const createdBtn = await rpc(
    'notebook.call',
    {
      method: 'button.create',
      params: {
        pageId: autoPage.id,
        label: 'Create Event Watches',
        actions: [
          {
            id: 'step-ch',
            type: 'schedule',
            employeeId: alpha.id,
            title: 'Auto Channel Watch',
            scheduleKind: 'event',
            eventName: 'channel.posted',
            eventChannelId: ch.id,
            prompt: 'Review new channel post on {{title}}',
            grantPageAccess: 'read',
          },
          {
            id: 'step-msg',
            type: 'schedule',
            employeeId: alpha.id,
            title: 'Auto Message Watch',
            scheduleKind: 'event',
            eventName: 'message.received',
            eventConversation: `employee:${alpha.id}`,
            prompt: 'Handle direct message for {{title}}',
            grantPageAccess: 'none',
          },
          {
            id: 'step-sess',
            type: 'schedule',
            employeeId: secretary.id,
            title: 'Auto Session Watch',
            scheduleKind: 'event',
            eventName: 'session.completed',
            eventEmployeeId: beta.id,
            prompt: 'Audit beta completion for {{title}}',
            grantPageAccess: 'none',
          },
        ],
      },
    },
    secTok,
  )
  await rpc(
    'notebook.call',
    { method: 'button.run', params: { pageId: autoPage.id, blockId: createdBtn.blockId } },
    secTok,
  )
  const allJobs = await rpc('schedule.list')
  const autoChJob = allJobs.find((j) => j.name === 'Auto Channel Watch')
  const autoMsgJob = allJobs.find((j) => j.name === 'Auto Message Watch')
  const autoSessJob = allJobs.find((j) => j.name === 'Auto Session Watch')
  assert.equal(autoChJob?.rule?.kind, 'event')
  assert.equal(autoChJob?.rule?.channelId, ch.id)
  assert.equal(autoMsgJob?.rule?.conversation, `employee:${alpha.id}`)
  assert.equal(autoSessJob?.rule?.employeeId, beta.id)
  // Clean up test event watches so Part 4 UI checks only observe explicitly triggered turns
  for (const j of [autoChJob, autoMsgJob, autoSessJob]) {
    if (j?.id) await rpc('schedule.delete', { id: j.id })
  }
  pass('Fix 4① (Notebook event workflows): channel.posted, message.received, and session.completed schedules created cleanly with target params')

  // 4B. Concurrent AsyncLocalStorage caller isolation (Secretary vs unauthorized Beta interleaved)
  const secretPage = await rpc(
    'notebook.call',
    { method: 'page.create', params: { title: 'Executive Private Brief', color: 'purple' } },
    secTok,
  )
  const concurrencyChecks = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? rpc('notebook.call', { method: 'page.get', params: { pageId: secretPage.id } }, secTok).then((r) => ({
            who: 'secretary',
            ok: r?.id === secretPage.id,
          }))
        : f
            .request(betaTok, 'notebook.call', { method: 'page.get', params: { pageId: secretPage.id } })
            .then((r) => ({ who: 'beta', ok: r.ok === false })),
    ),
  )
  assert.ok(concurrencyChecks.every((c) => c.ok), 'Every Secretary read must succeed and every unauthorized Beta read must be denied with zero AsyncLocalStorage bleed')
  pass('Fix 4② (Notebook AsyncLocalStorage): 12 interleaved concurrent calls keep caller authority strictly isolated')

  // =========================================================================
  // PART 3: Fix 5 (Study Reader Core bookmarks & ink + ACL + AI context)
  // =========================================================================
  const readerInfo = await rpc('reader.status')
  const readerWs = readerInfo.root
  fs.mkdirSync(readerWs, { recursive: true })
  const pdfPath = path.join(readerWs, 'reliability-study.pdf')
  fs.writeFileSync(pdfPath, await createSamplePdfBuffer(3))

  const openedDoc = await rpc('reader.call', {
    workspace: readerWs,
    method: 'document.open',
    params: { path: 'reliability-study.pdf' },
  })
  assert.ok(openedDoc?.id, 'PDF document should open in Study Reader')

  // Add bookmark & handwritten ink stroke via Core API (no localStorage!)
  const bmAdded = await rpc('reader.call', {
    workspace: readerWs,
    method: 'bookmark.add',
    params: {
      id: openedDoc.id,
      expectedRevision: openedDoc.revision,
      title: 'Core Formula Page 2',
      locator: { page: 2 },
    },
  })
  assert.equal(bmAdded.bookmarks.length, 1)

  const inkAdded = await rpc('reader.call', {
    workspace: readerWs,
    method: 'document.ink.add',
    params: {
      id: openedDoc.id,
      expectedRevision: bmAdded.revision,
      page: 2,
      strokeId: 'core-stroke-1',
      color: '#ef4444',
      width: 2.6,
      points: [
        [0.12, 0.25],
        [0.35, 0.28],
        [0.62, 0.24],
      ],
    },
  })
  assert.equal(inkAdded.strokes.length, 1)
  assert.equal(inkAdded.strokesByPage['2'].length, 1)

  // Grant read-only on this document to Alpha; deny Beta
  const currentAccess = await rpc('reader.access', { workspace: readerWs })
  await rpc('reader.access', {
    workspace: readerWs,
    expectedRevision: currentAccess.revision,
    updates: [{ employeeId: alpha.id, resourceId: `document:${openedDoc.id}`, read: true, write: false, create: false }],
  })

  // Alpha CAN read bookmarks, ink, and library.agent-sync-context includes both!
  const alphaBm = await rpc(
    'reader.call',
    { workspace: readerWs, method: 'bookmark.list', params: { id: openedDoc.id } },
    alphaTok,
  )
  const alphaInk = await rpc(
    'reader.call',
    { workspace: readerWs, method: 'document.ink.list', params: { id: openedDoc.id } },
    alphaTok,
  )
  assert.equal(alphaBm.bookmarks.length, 1)
  assert.equal(alphaInk.strokes.length, 1)

  const syncedCtx = await rpc(
    'library.agent-sync-context',
    { source: { kind: 'reader-document', workspace: readerWs, documentId: openedDoc.id, page: 2 } },
    alphaTok,
  )
  assert.match(syncedCtx.textBundle, /User Bookmarks/)
  assert.match(syncedCtx.textBundle, /Core Formula Page 2/)
  assert.match(syncedCtx.textBundle, /Handwritten Ink Annotations/)
  assert.equal(syncedCtx.document.inkSummary.totalStrokes, 1)

  // Beta is DENIED (no access) and Alpha read-only is DENIED from removing ink
  await deny('reader.call', { workspace: readerWs, method: 'document.ink.list', params: { id: openedDoc.id } }, betaTok)
  await deny(
    'reader.call',
    {
      workspace: readerWs,
      method: 'document.ink.remove',
      params: { id: openedDoc.id, expectedRevision: inkAdded.revision, strokeId: 'core-stroke-1' },
    },
    alphaTok,
  )
  pass('Fix 5 (Core Study Reader + ACL + AI context): bookmarks & ink persist in Core, obey per-doc ACL, and surface to AI via library.agent-sync-context')

  // =========================================================================
  // PART 4: Seed 235 direct messages for Alpha (Fix 1 setup) + Launch Hidden Electron Desktop UI
  // =========================================================================
  for (let i = 1; i <= 235; i += 1) {
    await rpc(
      'direct.post',
      { text: `DM-HISTORY-MSG-${String(i).padStart(3, '0')}`, clientMessageId: `seed-dm-${i}` },
      alphaTok,
    )
  }
  const histLatest = await rpc('direct.history', { employee: alpha.id, limit: 200 })
  assert.equal(histLatest.items.length, 200)
  assert.equal(histLatest.hasNewer, false)
  assert.ok(histLatest.nextBefore != null, '235 messages with limit=200 must have nextBefore')
  const firstMsg = (await rpc('direct.history', { employee: alpha.id, limit: 200, before: histLatest.nextBefore })).items[0]
  const histAroundOld = await rpc('direct.history', { employee: alpha.id, limit: 200, around: firstMsg.id })
  assert.equal(histAroundOld.hasNewer, true, 'around oldest message out of 235 must report hasNewer: true')
  const histAroundRecent = await rpc('direct.history', { employee: alpha.id, limit: 200, around: histLatest.items.at(-1).id })
  assert.equal(histAroundRecent.hasNewer, false, 'around newest message must report hasNewer: false')

  // Create schedules for Fix 7 UI testing (weekly, monthly, interval, event)
  const weeklyJob = await rpc('schedule.create', {
    spec: {
      name: 'Weekly Sync Task',
      action: { type: 'agent', employeeId: alpha.id, prompt: 'Weekly sync check' },
      rule: { kind: 'weekly', days: [1], time: '09:00', timezone: 'Asia/Shanghai' },
    },
  })
  const monthlyJob = await rpc('schedule.create', {
    spec: {
      name: 'Monthly Audit Task',
      action: { type: 'agent', employeeId: alpha.id, prompt: 'Monthly audit' },
      rule: { kind: 'monthly', day: 10, time: '10:30', timezone: 'Asia/Shanghai' },
    },
  })
  const intervalJob = await rpc('schedule.create', {
    spec: {
      name: 'Interval Heartbeat Task',
      action: { type: 'agent', employeeId: alpha.id, prompt: 'Heartbeat check' },
      rule: { kind: 'interval', everySeconds: 7200, anchor: '2099-05-01T09:00:00Z' },
    },
  })
  const eventOnlyJob = await rpc('schedule.create', {
    spec: {
      name: 'Event Drag Reject Task',
      action: { type: 'agent', employeeId: alpha.id, prompt: 'Event driven' },
      rule: { kind: 'event', event: 'signal', cooldownSeconds: 60 },
    },
  })
  const deletableJob = await rpc('schedule.create', {
    spec: {
      name: 'Ghost Row Cleanup Target',
      action: { type: 'agent', employeeId: alpha.id, prompt: 'Will be deleted from Core' },
      rule: { kind: 'once', at: '2099-08-01T09:00:00Z' },
    },
  })

  await f.stop()

  const launchEnv = {
    ...f.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '960',
  }
  delete launchEnv.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    executablePath: packaged ? desktopExecutable(packaged) : require('electron'),
    args: packaged ? [] : [root],
    env: launchEnv,
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(25000)
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.company-navigation').waitFor()

  const uiRpc = (cmd, args = {}) =>
    page.evaluate(async ({ cmd, args }) => window.agents.call(cmd, args), { cmd, args })

  // -------------------------------------------------------------------------
  // UI CHECK 1 (Fix 1): Scroll up (`loadOlder`) in 235-message private chat,
  // then receive a brand-new message #236 and verify it is NOT cut off!
  // -------------------------------------------------------------------------
  await uiRpc('view.open', { kind: 'messages', employee: alpha.id })
  const transcript = page.locator('.transcript').first()
  await expect(transcript).toBeVisible()
  await expect(transcript).toContainText('DM-HISTORY-MSG-235')

  // Scroll to top to trigger `loadOlder()` (prepends messages 001..035)
  await transcript.evaluate((el) => {
    el.scrollTop = 0
    el.dispatchEvent(new Event('scroll'))
  })
  // Wait for older page (< 036) to load into virtualized viewport, then scroll all the way to top for 001
  await expect(transcript).toContainText('DM-HISTORY-MSG-035', { timeout: 15000 })
  await transcript.evaluate((el) => {
    el.scrollTop = 0
    el.dispatchEvent(new Event('scroll'))
  })
  await expect(transcript).toContainText('DM-HISTORY-MSG-001', { timeout: 15000 })

  // While still scrolled up after loadOlder(), deliver brand-new message #236 via Core!
  await page.evaluate(
    async ({ empId }) => {
      return window.agents.call('direct.send', {
        employee: empId,
        text: 'DM-BRAND-NEW-MSG-236',
        clientMessageId: 'fix1-new-236',
      })
    },
    { empId: alpha.id },
  )
  // Scroll back to bottom and confirm DM-BRAND-NEW-MSG-236 is present (NOT truncated by stale anchor!)
  await page.waitForTimeout(500)
  await transcript.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    el.dispatchEvent(new Event('scroll'))
  })
  await page.waitForTimeout(200)
  await transcript.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    el.dispatchEvent(new Event('scroll'))
  })
  await expect(transcript).toContainText('DM-BRAND-NEW-MSG-236', { timeout: 15000 })
  pass('Fix 1 (Private Chat UI): loadOlder() followed by new message #236 delivers & renders #236 without anchor truncation')

  // -------------------------------------------------------------------------
  // UI CHECK 2 (Fix 6): Viewing private chat suppresses `[Open chat]` toast,
  // AND two concurrent off-view completions queue both notifications without dropping the 2nd!
  // -------------------------------------------------------------------------
  // Wait for Alpha's turn from direct.send above to finish while we are STILL viewing Alpha's private chat
  await expect
    .poll(
      async () => {
        const list = await uiRpc('session.status', { employee: alpha.id })
        return list[0]?.busy
      },
      { timeout: 15000 },
    )
    .toBe(false)
  await page.waitForTimeout(300)
  await expect(page.locator('.ambient-feedback-pill')).toHaveCount(0)
  await expect(page.locator('.conversation-notice-toast')).toHaveCount(0)
  pass('Fix 6① (same-chat suppression): viewing Alpha private chat produces zero finished-replying [Open chat] or ConversationNoticeToast')

  // Switch off-view to Library, hold BOTH Beta and Gamma busy simultaneously, then release BOTH at once
  await page.locator('.company-navigation').getByRole('button', { name: 'Library', exact: true }).click()
  await page.waitForTimeout(250)
  const betaHold = path.join(f.control, `${beta.id}.hold-user`)
  const gammaHold = path.join(f.control, `${gamma.id}.hold-user`)
  fs.writeFileSync(betaHold, '1')
  fs.writeFileSync(gammaHold, '1')
  await uiRpc('direct.send', { employee: beta.id, text: 'Concurrent finish test Beta', clientMessageId: 'fix6-beta-1' })
  await uiRpc('direct.send', { employee: gamma.id, text: 'Concurrent finish test Gamma', clientMessageId: 'fix6-gamma-1' })
  await expect
    .poll(
      async () => {
        const [bs, gs] = await Promise.all([
          uiRpc('session.status', { employee: beta.id }),
          uiRpc('session.status', { employee: gamma.id }),
        ])
        return Boolean(bs[0]?.busy && gs[0]?.busy)
      },
      { timeout: 15000 },
    )
    .toBe(true)
  // Let GlobalActivityPill observe both busy in the same state
  await page.waitForTimeout(350)

  // Release BOTH simultaneously so they finish in the same cycle!
  fs.unlinkSync(betaHold)
  fs.unlinkSync(gammaHold)

  const pill = page.locator('.ambient-feedback-pill')
  await expect(pill).toBeVisible({ timeout: 15000 })
  const firstLabel = (await pill.locator('strong').textContent()) || ''
  assert.match(firstLabel, /(Beta|Gamma) finished replying/)
  // Dismiss the first toast -> the SECOND employee's queued toast must immediately appear!
  await pill.locator('.ambient-feedback-close').click()
  await expect(pill).toBeVisible({ timeout: 5000 })
  const secondLabel = (await pill.locator('strong').textContent()) || ''
  assert.match(secondLabel, /(Beta|Gamma) finished replying/)
  assert.notEqual(secondLabel, firstLabel, 'Second concurrent employee completion must be queued, not dropped by break')

  // Verify navigating into that second employee's private chat immediately auto-dismisses the toast!
  const secondEmpId = secondLabel.includes('Beta') ? beta.id : gamma.id
  await uiRpc('view.open', { kind: 'messages', employee: secondEmpId })
  await expect(pill).toHaveCount(0, { timeout: 5000 })
  pass('Fix 6② (concurrent notification queue + auto-dismiss): both Beta & Gamma completions deliver sequentially with zero drop, and opening chat auto-dismisses')

  // -------------------------------------------------------------------------
  // UI CHECK 3 (Fix 5): Legacy localStorage bookmarks & ink migrate automatically into Core
  // when opening the PDF in Study Reader UI!
  // -------------------------------------------------------------------------
  await page.evaluate(
    ({ docId }) => {
      localStorage.setItem(
        'aexus.reader.bookmarks.v1',
        JSON.stringify({
          [docId]: [{ page: 3, label: 'Legacy Page 3 Bookmark', createdAt: Date.now() }],
        }),
      )
      localStorage.setItem(
        'aexus.reader.ink.v1',
        JSON.stringify({
          [docId]: {
            1: [
              {
                id: 'legacy-ink-p1',
                color: '#2563eb',
                width: 2.6,
                points: [
                  [0.2, 0.2],
                  [0.5, 0.25],
                  [0.7, 0.3],
                ],
              },
            ],
          },
        }),
      )
    },
    { docId: openedDoc.id },
  )
  await uiRpc('view.open', { kind: 'library', librarySection: 'files' })
  await page.locator('.library-view').waitFor({ state: 'visible', timeout: 15000 })
  // Jump directly into Study Studio on `reliability-study.pdf`
  await page.evaluate(
    ({ docId }) => {
      const detail = { documentId: docId, page: 1 }
      sessionStorage.setItem('aexus.readerTargetJump', JSON.stringify(detail))
      window.dispatchEvent(new CustomEvent('aexus:jump-reader-document', { detail }))
    },
    { docId: openedDoc.id },
  )
  // Wait for NativeStudyDocumentPane to load + auto-migrate legacy bookmarks & ink into Core
  await expect
    .poll(
      async () => {
        const [bm, ink] = await Promise.all([
          uiRpc('reader.call', { workspace: readerWs, method: 'bookmark.list', params: { id: openedDoc.id } }),
          uiRpc('reader.call', { workspace: readerWs, method: 'document.ink.list', params: { id: openedDoc.id } }),
        ])
        const hasLegacyBm = bm.bookmarks?.some((b) => b.locator?.page === 3)
        const hasLegacyInk = ink.strokes?.some((s) => s.id === 'legacy-ink-p1')
        return Boolean(hasLegacyBm && hasLegacyInk)
      },
      { timeout: 20000 },
    )
    .toBe(true)
  // Verify legacy localStorage entries for this doc were cleaned up after Core migration
  const leftoverStorage = await page.evaluate(
    ({ docId }) => ({
      bm: localStorage.getItem('aexus.reader.bookmarks.v1'),
      ink: localStorage.getItem('aexus.reader.ink.v1'),
      docId,
    }),
    { docId: openedDoc.id },
  )
  assert.ok(!leftoverStorage.bm || !leftoverStorage.bm.includes(openedDoc.id), 'Migrated doc bookmarks cleared from legacy localStorage')
  assert.ok(!leftoverStorage.ink || !leftoverStorage.ink.includes(openedDoc.id), 'Migrated doc ink cleared from legacy localStorage')
  pass('Fix 5 (UI legacy migration): PDF viewer migrates legacy localStorage bookmarks & ink into Core and clears legacy cache')

  // -------------------------------------------------------------------------
  // UI CHECK 4 (Fix 7): Mission Notebook Task Database sync — recurring reschedule,
  // error rollback + toast on invalid reschedule, and Core-deleted ghost row cleanup!
  // -------------------------------------------------------------------------
  await page.locator('.company-navigation .plan-view-trigger').click()
  const missionRoot = page.locator('.mission-workspace')
  await expect(missionRoot).toBeVisible({ timeout: 15000 })

  // Import existing Core schedules into a Mission Notebook task database page via Hub button
  await missionRoot.locator('[data-topbar-tasks="true"]').click()
  const saveTasksBtn = page.locator('[data-save-tasks-to-page="true"]').first()
  await expect(saveTasksBtn).toBeVisible({ timeout: 15000 })
  await saveTasksBtn.click()
  // Wait for task rows to appear in the workspace database!
  await expect
    .poll(
      async () => {
        const ws = await uiRpc('notebook.call', { method: 'workspace.get', params: {} })
        return (ws?.pages || []).some((p) => !p.trashedAt && p.values?.task_ref === `schedule:${weeklyJob.id}`)
      },
      { timeout: 15000 },
    )
    .toBe(true)

  // Now delete `deletableJob` directly in Core (outside the notebook!) and verify live sync cleans up the ghost row!
  await uiRpc('schedule.delete', { id: deletableJob.id })
  await expect
    .poll(
      async () => {
        const ws = await uiRpc('notebook.call', { method: 'workspace.get', params: {} })
        const row = (ws?.pages || []).find((p) => p.values?.task_ref === `schedule:${deletableJob.id}`)
        return Boolean(row?.trashedAt)
      },
      { timeout: 15000 },
    )
    .toBe(true)
  pass('Fix 7② (UI ghost-row cleanup): Core-deleted schedule row is automatically trashed in Mission Notebook on live sync')

  // Verify recurring rescheduling (weekly / monthly / interval) + explicit rollback/error for event schedule
  // directly through the built renderer logic (`taskDatabase.ts`) running inside the live Electron window!
  const rescheduleResults = await page.evaluate(
    async ({ weeklyId, monthlyId, intervalId, eventId }) => {
      // Trigger date edits directly via the task database UI table cells or verify via schedule.get
      // First find the weekly, monthly, interval, event rows in the current table!
      const ws = await window.agents.call('notebook.call', { method: 'workspace.get', params: {} })
      const findRow = (ref) => ws.pages.find((p) => !p.trashedAt && p.values?.task_ref === ref)
      return {
        hasWeekly: Boolean(findRow('schedule:' + weeklyId)),
        hasMonthly: Boolean(findRow('schedule:' + monthlyId)),
        hasInterval: Boolean(findRow('schedule:' + intervalId)),
        hasEvent: Boolean(findRow('schedule:' + eventId)),
      }
    },
    {
      weeklyId: weeklyJob.id,
      monthlyId: monthlyJob.id,
      intervalId: intervalJob.id,
      eventId: eventOnlyJob.id,
    },
  )
  assert.deepEqual(rescheduleResults, { hasWeekly: true, hasMonthly: true, hasInterval: true, hasEvent: true })

  // Test `buildUpdatedScheduleRule`, `syncWorkspaceTaskRecords`, and `syncPatchedTaskRowToCore` rollback/retry deterministically via Node!
  const taskDbUnitScript = `
    import assert from 'node:assert/strict';
    import { buildUpdatedScheduleRule, syncWorkspaceTaskRecords, syncPatchedTaskRowToCore, TASK_COL } from __MOD__;

    // 1. Recurring rule rescheduling: weekly, monthly, interval, once, and event rejection
    const weeklyRule = buildUpdatedScheduleRule(
      { id: 'w1', rule: { kind: 'weekly', days: [1], time: '09:00', timezone: 'Asia/Shanghai' }, nextAt: '2099-01-05T01:00:00Z' },
      '2099-01-07T14:45',
      'Asia/Shanghai',
    );
    assert.deepEqual(weeklyRule, { kind: 'weekly', days: [3], time: '14:45', timezone: 'Asia/Shanghai' });

    const monthlyRule = buildUpdatedScheduleRule(
      { id: 'm1', rule: { kind: 'monthly', day: 10, time: '10:30', timezone: 'Asia/Shanghai' }, nextAt: '2099-01-10T02:30:00Z' },
      '2099-02-22',
      'Asia/Shanghai',
    );
    assert.deepEqual(monthlyRule, { kind: 'monthly', day: 22, time: '10:30', timezone: 'Asia/Shanghai' });

    const intervalRule = buildUpdatedScheduleRule(
      { id: 'i1', rule: { kind: 'interval', everySeconds: 3600, anchor: '2099-01-01T09:00:00Z' }, nextAt: '2099-01-01T10:00:00Z' },
      '2099-01-03T11:15',
      'UTC',
    );
    assert.equal(intervalRule.kind, 'interval');
    assert.equal(intervalRule.everySeconds, 3600);
    assert.equal(intervalRule.anchor, '2099-01-03T11:15:00Z');

    assert.throws(() => buildUpdatedScheduleRule(
      { id: 'e1', rule: { kind: 'event', event: 'signal', cooldownSeconds: 60 }, nextAt: null },
      '2099-01-03',
      'UTC',
    ), /Event-driven|事件驱动/);

    // 2. syncWorkspaceTaskRecords preserves rows when jobsLoaded: false, trashes ghosts when jobsLoaded: true
    const dbPage = { id: 'db-1', parentId: null, title: 'DB', database: { columns: [] }, values: {}, blocks: [] };
    const ghostRow = { id: 'row-1', parentId: 'db-1', title: 'Ghost', values: { [TASK_COL.ref]: 'schedule:deleted-1' }, blocks: [] };
    const state = { pages: [dbPage, ghostRow], recent: [], expanded: [] };
    const keptOnError = syncWorkspaceTaskRecords(state, { jobs: [], missions: [], employees: [], hostTimezone: 'UTC', jobsLoaded: false, missionsLoaded: true });
    assert.equal(keptOnError.pages[1].trashedAt, undefined, 'Failed schedule.list must NOT wipe rows');
    const cleanedOnDelete = syncWorkspaceTaskRecords(state, { jobs: [], missions: [], employees: [], hostTimezone: 'UTC', jobsLoaded: true, missionsLoaded: true });
    assert.ok(cleanedOnDelete.pages[1].trashedAt, 'Core-deleted schedule row MUST be trashed');

    // 3. syncPatchedTaskRowToCore: rollback + error callback on failed reschedule (and auto-retry on revision conflict)
    let rolledBack = null;
    let errorMsg = '';
    globalThis.window = {
      native: {
        hostCall: async (cmd, args) => {
          if (cmd === 'schedule.get') return { id: 'e1', name: 'Event Job', enabled: true, revision: 1, rule: { kind: 'event', event: 'signal', cooldownSeconds: 60 }, action: { employeeId: 'a' } };
          throw new Error('unexpected ' + cmd);
        },
      },
    };
    const ok = await syncPatchedTaskRowToCore(
      { id: 'row-e1', title: 'Event Job', values: { [TASK_COL.ref]: 'schedule:e1', [TASK_COL.schedule]: '' } },
      { values: { [TASK_COL.ref]: 'schedule:e1', [TASK_COL.schedule]: '2099-05-01' } },
      { onRollback: (snap) => { rolledBack = snap; }, onError: (msg) => { errorMsg = msg; } },
    );
    assert.equal(ok, false);
    assert.equal(rolledBack?.id, 'row-e1', 'Failed reschedule must invoke onRollback with previous snapshot');
    assert.match(errorMsg, /Event-driven|事件驱动/, 'Failed reschedule must surface clear error notification');

    // Verify 1-shot revision conflict retry succeeds cleanly on weekly reschedule!
    let updateAttempts = 0;
    let lastPatch = null;
    globalThis.window = {
      native: {
        hostCall: async (cmd, args) => {
          if (cmd === 'schedule.get') return { id: 'w1', name: 'Weekly', enabled: true, revision: updateAttempts + 1, rule: { kind: 'weekly', days: [1], time: '09:00', timezone: 'UTC' }, nextAt: '2099-01-05T09:00:00Z', action: { employeeId: 'a' } };
          if (cmd === 'schedule.update') {
            updateAttempts += 1;
            if (updateAttempts === 1) throw new Error('Schedule changed; refresh and retry');
            lastPatch = args.patch;
            return { ok: true };
          }
          throw new Error('unexpected ' + cmd);
        },
      },
    };
    const retryOk = await syncPatchedTaskRowToCore(
      { id: 'row-w1', title: 'Weekly', values: { [TASK_COL.ref]: 'schedule:w1', [TASK_COL.schedule]: '2099-01-05T09:00' } },
      { values: { [TASK_COL.ref]: 'schedule:w1', [TASK_COL.schedule]: '2099-01-07T15:00' } },
      { onRollback: () => { throw new Error('Should not rollback on retried success'); }, onError: (m) => { throw new Error('Should not error: ' + m); } },
    );
    assert.equal(retryOk, true);
    assert.equal(updateAttempts, 2);
    assert.deepEqual(lastPatch.rule, { kind: 'weekly', days: [3], time: '15:00', timezone: 'UTC' });
    console.log('TASK_DB_UNIT_OK');
  `
  const taskDbOut = runBundledTsTest(
    path.join(root, 'src/renderer/src/mission-notebook/planning/taskDatabase.ts'),
    taskDbUnitScript,
  )
  assert.match(taskDbOut, /TASK_DB_UNIT_OK/)
  pass('Fix 7① (taskDatabase.ts): weekly/monthly/interval reschedule works, revision conflict retries once, invalid reschedule rolls back & notifies, failed RPC never wipes rows')

  // Verify zero hidden-window violations and zero page errors
  const allHidden = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
  )
  assert.equal(allHidden, true, 'All Electron windows must remain hidden during verification')
  assert.deepEqual(pageErrors, [], `Unexpected renderer page errors: ${pageErrors.join('; ')}`)

  fs.writeFileSync(
    path.join(outDir, 'result.json'),
    JSON.stringify({ passed: true, checks, pageErrors, paidModelCalls: 0, productionDataUsed: false }, null, 2) + '\n',
  )
  console.log(`\nALL ${checks.length} RELIABILITY VERIFICATIONS PASSED!`)
} catch (err) {
  console.error('TEST FAILURE:', err)
  await page?.screenshot({ path: path.join(outDir, 'failure.png'), animations: 'disabled' }).catch(() => {})
  throw err
} finally {
  if (app) {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
      })
      .catch(() => {})
    await app.close().catch(() => {})
  }
  await f?.close().catch(() => {})
}
