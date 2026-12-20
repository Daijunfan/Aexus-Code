// Comprehensive deterministic E2E verification for Group Chat Steer:
//   Part A (Core + Real bin/agents CLI + Permissions + Rollback + Edge Cases):
//     1. Consecutive messages while group members are busy -> Message 2 queues cleanly
//     2. Permission boundaries (ordinary Employee rejected from chat.steer & chat.send --mode steer)
//     3. Validation boundaries (attachments with mode=steer, empty text, invalid recipients, cross-group busy)
//     4. Engine failure rollback: failed turn/steer atomically restores queued item to front of pendingMessages
//     5. Single-member `chat.steer` via real `bin/agents` CLI + promote remaining via `chat.steer`
//     6. No duplicate queued execution after active turn completes + steeredAt audit + native transcript origin
//     7. Direct `chat.send --mode steer` with mixed busy + idle recipients + idempotency key mode conflict
//   Part B (Real Hidden-Window Electron Desktop UI E2E via Playwright — Light & Dark Screenshots):
//     1. Group composer shows `Steer now` (`立即追加`) when target members are actively running
//     2. Consecutive Enter send produces Queued Message 2 with 1-click inline `Steer now` button
//     3. Delivery Details popover shows per-member `Steer now` and footer `Steer queued`
//     4. Clicking single-member steer then inline steer promotes all queued deliveries to active `running` + `steered`
//     5. Dark theme verification: direct composer `Steer now` injects immediately without queuing + queued dark pill
//     6. Releasing active turns settles both primary and steered messages to `completed` with 0 page errors
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const fixtureCodex = path.join(root, 'test', 'fixtures', 'bots-craft-codex.cjs')
const outDir =
  process.env.AEXUS_GROUP_STEER_SHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/group-steer-verify'
const tag = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
fs.mkdirSync(outDir, { recursive: true })

let f, app, page
const pageErrors = []

try {
  const packaged = process.env.AEXUS_BOT_TEST_APP
  const packagedEntry = packaged ? path.join(packaged, 'Contents/Resources/app.asar/out/main/daemon.js') : undefined
  f = await fixtureCore(
    {
      CODEX_BIN: fixtureCodex,
      ...(packaged
        ? {
            ELECTRON_RUN_AS_NODE: '1',
            AEXUS_BOT_TEST_CORE_EXECUTABLE: desktopExecutable(packaged),
            AEXUS_BOT_BUILTIN_PLUGINS: path.join(packaged, 'Contents/Resources/plugins'),
          }
        : {}),
    },
    process.env.AEXUS_BOT_TEST_CORE_ENTRY ?? packagedEntry,
  )

  const secretary = await f.create('Secretary', 'secretary')
  const mobai = await f.create('墨白·杂志视觉', 'employee')
  const jizhou = await f.create('极昼·锋芒信息图', 'employee')
  const jianbai = await f.create('简白·极简大字报', 'employee')
  const secTok = await f.token(secretary.id)
  const mobaiTok = await f.token(mobai.id)

  const rpc = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const deny = async (cmd, args = {}, token = null, pattern = null) => {
    const res = await f.request(token, cmd, args)
    assert.equal(res.ok, false, `${cmd} must reject`)
    if (pattern) assert.match(res.error, pattern)
  }
  const controlFile = (id, suffix) => path.join(f.control, id + suffix)
  const getMsg = async (groupId, msgId) => {
    const hist = await rpc('chat.history', { id: groupId, limit: 100 })
    return hist.messages.find((m) => m.id === msgId)
  }
  const readSteer = (id) => {
    const file = controlFile(id, '-steer.json')
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  }
  const clearSteer = (...ids) => {
    for (const id of ids) fs.rmSync(controlFile(id, '-steer.json'), { force: true })
  }

  fs.writeFileSync(path.join(f.control, 'auto-post-all'), '1')

  const group = await f.cli(
    'chat',
    'create',
    '--name',
    '海报设计三剑客',
    '--members',
    JSON.stringify([mobai.id, jizhou.id, jianbai.id]),
  )
  const otherGroup = await f.cli(
    'chat',
    'create',
    '--name',
    '另一个讨论组',
    '--members',
    JSON.stringify([mobai.id, jizhou.id]),
  )

  // --- PART A: CORE + REAL CLI + PERMISSIONS + ROLLBACK + EDGE CASES ---

  // Hold all 3 members mid-turn
  for (const emp of [mobai, jizhou, jianbai]) fs.writeFileSync(controlFile(emp.id, '.hold-user'), '1')

  const msg1 = await rpc('chat.send', {
    id: group.id,
    text: '太丑了，重做！',
    clientMessageId: 'steer-e2e-msg-1',
  })
  await f.until(async () => {
    const m = await getMsg(group.id, msg1.id)
    return m?.deliveries.every((d) => d.status === 'running') ? m : null
  }, 'msg1 all 3 recipients actively running')

  // Consecutive message 2 (default enqueue) -> all 3 become queued
  const msg2 = await rpc('chat.send', {
    id: group.id,
    text: '不要做太花哨，就是简单的一个背景模板，然后把文字放上去，重点强调举孝廉三个字。',
    clientMessageId: 'steer-e2e-msg-2',
  })
  await f.until(async () => {
    const m = await getMsg(group.id, msg2.id)
    return m?.deliveries.every((d) => d.status === 'queued') ? m : null
  }, 'msg2 all 3 recipients queued')

  for (const emp of [mobai, jizhou, jianbai]) {
    const q = await rpc('session.queue', { employee: emp.id })
    assert.equal(q.length, 1, `${emp.title} should have 1 queued item before steer`)
  }

  // Security & validation boundaries
  await deny('chat.steer', { id: group.id, messageId: msg2.id }, mobaiTok, /Forbidden|Only the user|Secretary/)
  await deny(
    'chat.send',
    { id: group.id, text: 'Unauthorized steer attempt', mode: 'steer', clientMessageId: 'unauth-steer' },
    mobaiTok,
    /Only the user|Secretary/,
  )
  await deny(
    'chat.send',
    { id: group.id, text: '   ', mode: 'steer', clientMessageId: 'empty-steer' },
    null,
    /non-empty/,
  )
  await deny(
    'chat.send',
    { id: group.id, text: 'With file', files: ['missing.txt'], mode: 'steer', clientMessageId: 'file-steer' },
    null,
    /Queue attachments/,
  )
  await deny(
    'chat.steer',
    { id: group.id, messageId: msg2.id, employeeIds: [secretary.id] },
    secTok,
    /original message recipients/,
  )

  // Cross-group isolation: a message queued in otherGroup MUST NOT steer mobai's turn in `group`
  const otherMsg = await rpc('chat.send', {
    id: otherGroup.id,
    text: '另一个群的排队消息',
    mentions: [mobai.id],
    clientMessageId: 'other-group-msg-1',
  })
  await f.until(async () => {
    const m = await getMsg(otherGroup.id, otherMsg.id)
    return m?.deliveries.find((d) => d.employeeId === mobai.id)?.status === 'queued' ? m : null
  }, 'otherGroup msg queued on mobai')
  const crossGroupSteer = await rpc('chat.steer', { id: otherGroup.id, messageId: otherMsg.id, employeeIds: [mobai.id] })
  assert.deepEqual(crossGroupSteer.steeredEmployeeIds, [], 'Cannot steer across different groups')
  assert.equal(crossGroupSteer.skipped[0]?.employeeId, mobai.id)
  assert.match(crossGroupSteer.skipped[0]?.reason ?? '', /another conversation/i)
  // Dequeue the cross-group test message from both otherGroup members so queues stay clean for msg2 checks
  for (const emp of [mobai, jizhou]) {
    const empQueue = await rpc('session.queue', { employee: emp.id })
    const otherQ = empQueue.find((item) => item.chat?.groupId === otherGroup.id)
    if (otherQ) await rpc('session.dequeue', { employee: emp.id, messageId: otherQ.id })
  }
  console.log('PASS A1: Consecutive queueing, permissions, validation & cross-group isolation verified')

  // Rollback check: when engine rejects turn/steer, queued item MUST be restored intact to pendingMessages
  fs.writeFileSync(controlFile(mobai.id, '.steer-fail'), '1')
  const failedSteer = await rpc('chat.steer', { id: group.id, messageId: msg2.id, employeeIds: [mobai.id] })
  assert.deepEqual(failedSteer.steeredEmployeeIds, [], 'Rejected engine steer must not report steered')
  assert.equal(failedSteer.skipped[0]?.employeeId, mobai.id)
  assert.equal(
    failedSteer.message.deliveries.find((d) => d.employeeId === mobai.id)?.status,
    'queued',
    'Delivery must remain queued after failed steer',
  )
  const restoredQ = await rpc('session.queue', { employee: mobai.id })
  assert.equal(restoredQ.length, 1, 'Queued entry must be restored on engine steer failure')
  fs.rmSync(controlFile(mobai.id, '.steer-fail'), { force: true })
  console.log('PASS A2: Engine steer failure rollback verified (queue intact)')

  // Real CLI single-member steer (Secretary steers mobai only)
  clearSteer(mobai.id, jizhou.id, jianbai.id)
  const singleSteer = await f.call(
    secTok,
    'chat',
    'steer',
    group.id,
    '--message',
    msg2.id,
    '--members',
    JSON.stringify([mobai.id]),
  )
  assert.deepEqual(singleSteer.steeredEmployeeIds, [mobai.id], 'singleSteer result: ' + JSON.stringify(singleSteer))
  const mobaiDel = singleSteer.message.deliveries.find((d) => d.employeeId === mobai.id)
  assert.equal(mobaiDel?.status, 'running')
  assert.ok(typeof mobaiDel?.steeredAt === 'number' && mobaiDel.steeredAt > 0, 'steeredAt recorded')
  assert.equal(mobaiDel?.steeredBy?.employeeId, secretary.id, 'steeredBy records Secretary')
  assert.equal((await rpc('session.queue', { employee: mobai.id })).length, 0, 'mobai queue atomically drained')
  const mobaiSteerPayload = readSteer(mobai.id)
  assert.ok(mobaiSteerPayload, 'mobai received native turn/steer')
  assert.match(mobaiSteerPayload.input?.[0]?.text ?? '', /"steered":true/)
  assert.match(mobaiSteerPayload.input?.[0]?.text ?? '', /"acknowledged":true/)
  assert.match(mobaiSteerPayload.input?.[0]?.text ?? '', /举孝廉/)
  assert.equal(
    singleSteer.message.deliveries.find((d) => d.employeeId === jizhou.id)?.status,
    'queued',
    'jizhou stays queued',
  )

  // Promote remaining queued recipients via real CLI (all remaining)
  const restSteer = await f.cli('chat', 'steer', group.id, '--message', msg2.id)
  assert.deepEqual([...restSteer.steeredEmployeeIds].sort(), [jizhou.id, jianbai.id].sort())
  for (const emp of [mobai, jizhou, jianbai]) {
    assert.equal((await rpc('session.queue', { employee: emp.id })).length, 0, `${emp.title} queue is empty`)
    assert.ok(readSteer(emp.id), `${emp.title} received native turn/steer`)
  }

  // Idempotent second chat.steer call -> 0 steered, no duplicate
  const noopSteer = await rpc('chat.steer', { id: group.id, messageId: msg2.id })
  assert.deepEqual(noopSteer.steeredEmployeeIds, [], 'Already-steered running deliveries are not double-steered')

  // Record work.json timestamps before release so we verify msg2 does NOT trigger a duplicate turn!
  const workBefore = Object.fromEntries(
    [mobai, jizhou, jianbai].map((emp) => [emp.id, JSON.parse(fs.readFileSync(controlFile(emp.id, '-work.json'), 'utf8'))]),
  )

  // Instruct mobai to call aexus_bot_discussion_post targeting steered msg2.id (and verify an unsteered bogus id still fails)
  fs.writeFileSync(controlFile(mobai.id, '.post-steered'), '1')
  fs.writeFileSync(controlFile(mobai.id, '.post-steered-check-bogus'), '1')

  // Release all 3 turns -> BOTH msg1 and steered msg2 MUST transition cleanly to completed!
  for (const emp of [mobai, jizhou, jianbai]) fs.rmSync(controlFile(emp.id, '.hold-user'), { force: true })
  await f.until(async () => {
    const m1 = await getMsg(group.id, msg1.id)
    const m2 = await getMsg(group.id, msg2.id)
    return m1?.deliveries.every((d) => d.status === 'completed') && m2?.deliveries.every((d) => d.status === 'completed')
      ? { m1, m2 }
      : null
  }, 'msg1 and steered msg2 both settle to completed')

  // Verify aexus_bot_discussion_post targeting steered msg2.id succeeded via state.steeredChats
  const steerPostPath = controlFile(mobai.id, '-steer-post.json')
  const steerPostBogusPath = controlFile(mobai.id, '-steer-post-bogus.json')
  assert.ok(fs.existsSync(steerPostPath), 'Expected mobai to invoke aexus_bot_discussion_post for steered msg2')
  const steerPostRes = JSON.parse(fs.readFileSync(steerPostPath, 'utf8'))
  assert.equal(steerPostRes.error, undefined, `Steered discussion post failed: ${JSON.stringify(steerPostRes)}`)
  assert.ok(!steerPostRes.result?.isError, `Steered discussion post returned MCP error: ${JSON.stringify(steerPostRes)}`)
  assert.ok(fs.existsSync(steerPostBogusPath), 'Expected bogus messageId rejection check')
  const steerPostBogusRes = JSON.parse(fs.readFileSync(steerPostBogusPath, 'utf8'))
  const bogusErrText = steerPostBogusRes.error?.message || steerPostBogusRes.result?.content?.[0]?.text || ''
  assert.ok(
    Boolean(steerPostBogusRes.error || steerPostBogusRes.result?.isError) && /does not match/i.test(bogusErrText),
    `Unsteered bogus messageId must be rejected by discussion tool, got: ${JSON.stringify(steerPostBogusRes)}`,
  )
  const histAfterSteerPost = await rpc('chat.history', { id: group.id, limit: 100 })
  const steeredReplyMsg = histAfterSteerPost.messages.find(
    (m) => m.author?.employeeId === mobai.id && m.replyTo === msg2.id && m.text.includes(`Steered reply for ${msg2.id.slice(-6)}`),
  )
  assert.ok(steeredReplyMsg, `Expected mobai public reply referencing steered msg2 (${msg2.id}) in group history`)
  fs.rmSync(controlFile(mobai.id, '.post-steered'), { force: true })
  fs.rmSync(controlFile(mobai.id, '.post-steered-check-bogus'), { force: true })

  const finalMsg2 = await getMsg(group.id, msg2.id)
  for (const emp of [mobai, jizhou, jianbai]) {
    const d = finalMsg2.deliveries.find((x) => x.employeeId === emp.id)
    assert.ok(d?.steeredAt > 0, `steeredAt preserved after completion for ${emp.title}`)
    const workAfter = JSON.parse(fs.readFileSync(controlFile(emp.id, '-work.json'), 'utf8'))
    assert.equal(workAfter.turn, workBefore[emp.id].turn, `${emp.title} did NOT start a duplicate queued turn for msg2`)
    const transcript = await rpc('session.transcript', { employee: emp.id })
    assert.ok(
      transcript.items.some((item) => item.role === 'user' && item.context?.origin?.kind === 'group' && item.context.origin.messageId === msg2.id),
      `Transcript records steered group origin for ${emp.title}`,
    )
  }
  console.log('PASS A3: Single & batch chat.steer CLI, atomic dequeue, no duplicate turn & completion sync verified')

  // Direct `chat.send --mode steer` with mixed busy (mobai, jizhou) + idle (jianbai) recipients!
  fs.writeFileSync(controlFile(mobai.id, '.hold-user'), '1')
  fs.writeFileSync(controlFile(jizhou.id, '.hold-user'), '1')
  const msg3 = await rpc('chat.send', {
    id: group.id,
    text: '墨白和极昼先做第一版。',
    mentions: [mobai.id, jizhou.id],
    clientMessageId: 'steer-e2e-msg-3',
  })
  await f.until(async () => {
    const m = await getMsg(group.id, msg3.id)
    const mRun = m?.deliveries.find((d) => d.employeeId === mobai.id)?.status === 'running'
    const jRun = m?.deliveries.find((d) => d.employeeId === jizhou.id)?.status === 'running'
    const bDone = m?.deliveries.find((d) => d.employeeId === jianbai.id)?.status === 'completed'
    return mRun && jRun && bDone ? m : null
  }, 'mobai & jizhou running while jianbai finished awareness and is idle')

  clearSteer(mobai.id, jizhou.id, jianbai.id)
  const msg4 = await f.cli(
    'chat',
    'send',
    group.id,
    '--text',
    '统一改成深蓝主色，简白同步起一版极简对照。',
    '--mode',
    'steer',
    '--client-message-id',
    'steer-e2e-msg-4',
  )
  assert.ok(msg4.deliveries.find((d) => d.employeeId === mobai.id)?.steeredAt > 0, 'Busy mobai steered directly')
  assert.ok(msg4.deliveries.find((d) => d.employeeId === jizhou.id)?.steeredAt > 0, 'Busy jizhou steered directly')
  assert.equal(msg4.deliveries.find((d) => d.employeeId === jianbai.id)?.steeredAt, undefined, 'Idle jianbai ran normally')
  assert.ok(readSteer(mobai.id) && readSteer(jizhou.id), 'Both busy members received native steer')

  // Idempotency check on mode=steer vs mode=enqueue
  const msg4Retry = await rpc('chat.send', {
    id: group.id,
    text: '统一改成深蓝主色，简白同步起一版极简对照。',
    mode: 'steer',
    clientMessageId: 'steer-e2e-msg-4',
  })
  assert.equal(msg4Retry.id, msg4.id, 'Same clientMessageId + same mode is idempotent')
  await deny(
    'chat.send',
    {
      id: group.id,
      text: '统一改成深蓝主色，简白同步起一版极简对照。',
      mode: 'enqueue',
      clientMessageId: 'steer-e2e-msg-4',
    },
    null,
    /different content/,
  )

  fs.rmSync(controlFile(mobai.id, '.hold-user'), { force: true })
  fs.rmSync(controlFile(jizhou.id, '.hold-user'), { force: true })
  await f.until(async () => {
    const m4 = await getMsg(group.id, msg4.id)
    return m4?.deliveries.every((d) => d.status === 'completed') ? m4 : null
  }, 'msg4 mixed steered + normal deliveries all complete')
  // Wait for all background awareness deliveries to drain cleanly
  await f.until(async () => {
    for (const emp of [mobai, jizhou, jianbai]) {
      const info = await rpc('session.info', { employee: emp.id })
      const q = await rpc('session.queue', { employee: emp.id })
      if (info?.busy || q.length > 0) return null
    }
    return true
  }, 'all members idle after msg4')
  console.log('PASS A4: Direct `chat.send --mode steer` (mixed busy+idle) & idempotency conflict verified')

  // --- PART A5: REGRESSION HARDENING (Turn 2+ startup gate, in-flight turn-end race, FIFO preservation, Forum Topics, Channel) ---
  const soloGroup = await rpc('chat.create', { name: '回归验证单人组', members: [mobai.id] })
  // A5.1: Turn 2+ delayed turn/start MUST wait for Turn 2 ID (not send stale Turn 1 ID)
  fs.writeFileSync(controlFile(mobai.id, '.hold-user'), '1')
  fs.writeFileSync(controlFile(mobai.id, '.delay-turn-start'), '1')
  clearSteer(mobai.id)
  const t2Primary = await rpc('chat.send', { id: soloGroup.id, text: 'Turn 2 delayed startup primary' })
  await f.until(async () => (await getMsg(soloGroup.id, t2Primary.id))?.deliveries[0]?.status === 'running' ? true : null, 't2Primary running')
  const t2Steer = await rpc('chat.send', { id: soloGroup.id, text: 'Steer during Turn 2 startup', mode: 'steer' })
  assert.equal(t2Steer.deliveries[0].status, 'running', 'Turn 2+ delayed startup must steer directly instead of queuing')
  assert.ok(t2Steer.deliveries[0].steeredAt > 0, 'Turn 2+ steeredAt recorded')
  const t2Work = JSON.parse(fs.readFileSync(controlFile(mobai.id, '-work.json'), 'utf8'))
  const t2SteerRec = readSteer(mobai.id)
  assert.equal(t2SteerRec?.expectedTurnId, t2Work.turn, 'turn/steer must carry active Turn 2 ID, never stale Turn 1 ID')
  fs.rmSync(controlFile(mobai.id, '.delay-turn-start'), { force: true })

  // A5.2: Failed steer of 2nd queued item preserves exact FIFO queue order [qFirst, qSecond]
  const qFirst = await rpc('chat.send', { id: soloGroup.id, text: 'FIFO_FIRST_QUEUED' })
  const qSecond = await rpc('chat.send', { id: soloGroup.id, text: 'FIFO_SECOND_QUEUED' })
  await f.until(async () => (await rpc('session.queue', { employee: mobai.id })).length === 2 ? true : null, '2 queued for FIFO check')
  const orderBefore = (await rpc('session.queue', { employee: mobai.id })).map((x) => x.text)
  fs.writeFileSync(controlFile(mobai.id, '.steer-fail'), '1')
  const failSecond = await rpc('chat.steer', { id: soloGroup.id, messageId: qSecond.id })
  assert.deepEqual(failSecond.steeredEmployeeIds, [])
  const orderAfter = (await rpc('session.queue', { employee: mobai.id })).map((x) => x.text)
  assert.deepEqual(orderAfter, orderBefore, 'Failed steer of 2nd queued item must preserve FIFO queue order')
  fs.rmSync(controlFile(mobai.id, '.steer-fail'), { force: true })

  // A5.3: Turn completes + steer rejects while 2 items queued -> FIFO execution order [FIFO_FIRST, FIFO_SECOND] preserved!
  fs.rmSync(controlFile(mobai.id, '-starts.log'), { force: true })
  fs.writeFileSync(controlFile(mobai.id, '.race-fail-after-complete'), '1')
  fs.rmSync(controlFile(mobai.id, '.hold-user'), { force: true })
  const raceReject = await rpc('chat.steer', { id: soloGroup.id, messageId: qFirst.id })
  assert.deepEqual(raceReject.steeredEmployeeIds, [])
  await f.until(async () => {
    const a = await getMsg(soloGroup.id, qFirst.id)
    const b = await getMsg(soloGroup.id, qSecond.id)
    return a?.deliveries[0]?.status === 'completed' && b?.deliveries[0]?.status === 'completed' ? true : null
  }, 'FIFO queued messages complete')
  fs.rmSync(controlFile(mobai.id, '.race-fail-after-complete'), { force: true })
  const startsOrder = fs.readFileSync(controlFile(mobai.id, '-starts.log'), 'utf8').trim().split('\n')
  const firstIdx = startsOrder.findIndex((line) => line.includes('FIFO_FIRST_QUEUED'))
  const secondIdx = startsOrder.findIndex((line) => line.includes('FIFO_SECOND_QUEUED'))
  assert.ok(firstIdx >= 0 && secondIdx > firstIdx, `FIFO_FIRST must execute before FIFO_SECOND: ${JSON.stringify(startsOrder)}`)

  // A5.4: Turn completes while driver.steer() is in flight -> steered delivery settles to completed (never stuck running!)
  fs.writeFileSync(controlFile(mobai.id, '.hold-user'), '1')
  const rPrimary = await rpc('chat.send', { id: soloGroup.id, text: 'In-flight race primary' })
  await f.until(async () => (await getMsg(soloGroup.id, rPrimary.id))?.deliveries[0]?.status === 'running' ? true : null, 'rPrimary running')
  // A5.4a: MCP `aexus_bot_discussion_post` invoked BEFORE `turn/steer` RPC even returns MUST succeed via pendingSteeredChats!
  fs.writeFileSync(controlFile(mobai.id, '.race-post-during-steer'), '1')
  const rInflightPost = await rpc('chat.send', { id: soloGroup.id, text: 'In-flight MCP post steer', mode: 'steer' })
  fs.rmSync(controlFile(mobai.id, '.race-post-during-steer'), { force: true })
  const inflightPostRec = JSON.parse(fs.readFileSync(controlFile(mobai.id, '-steer-post-inflight.json'), 'utf8'))
  assert.equal(inflightPostRec.error, undefined, `In-flight steered MCP post failed: ${JSON.stringify(inflightPostRec)}`)
  assert.ok(!inflightPostRec.result?.isError, `In-flight steered MCP post returned error: ${JSON.stringify(inflightPostRec)}`)
  const soloHistInflight = await rpc('chat.history', { id: soloGroup.id, limit: 50 })
  assert.ok(
    soloHistInflight.messages.some(
      (m) => m.author?.employeeId === mobai.id && m.replyTo === rInflightPost.id && m.text.includes(`In-flight steered post for ${rInflightPost.id.slice(-6)}`),
    ),
    'Expected public reply published while turn/steer RPC was still in flight',
  )
  const rQueued = await rpc('chat.send', { id: soloGroup.id, text: 'In-flight race steered' })
  await f.until(async () => (await getMsg(soloGroup.id, rQueued.id))?.deliveries[0]?.status === 'queued' ? true : null, 'rQueued queued')
  fs.writeFileSync(controlFile(mobai.id, '.race-complete-before-steer-reply'), '1')
  const rSteerRes = await rpc('chat.steer', { id: soloGroup.id, messageId: rQueued.id })
  assert.deepEqual(rSteerRes.steeredEmployeeIds, [mobai.id])
  await f.until(async () => {
    const m = await getMsg(soloGroup.id, rQueued.id)
    return m?.deliveries[0]?.status === 'completed' ? m : null
  }, 'rQueued settles cleanly to completed')
  const rQueuedFinalDel = (await getMsg(soloGroup.id, rQueued.id))?.deliveries[0]
  assert.ok(rQueuedFinalDel?.steeredAt > 0, 'rQueued preserves steeredAt')
  assert.ok(rQueuedFinalDel?.readAt > 0, 'rQueued preserves readAt')
  assert.ok(rQueuedFinalDel?.steeredBy, 'rQueued preserves steeredBy')
  fs.rmSync(controlFile(mobai.id, '.race-complete-before-steer-reply'), { force: true })
  fs.rmSync(controlFile(mobai.id, '.hold-user'), { force: true })

  // A5.5: Forum Topics cross-topic isolation + same-topic steer
  const soloDet = await rpc('chat.details', { id: soloGroup.id })
  await rpc('chat.details-update', { id: soloGroup.id, expectedRevision: soloDet.revision ?? 1, patch: { topicsEnabled: true } })
  const topicA = await rpc('chat.topic-create', { id: soloGroup.id, name: 'Topic Alpha', clientRequestId: 'steer-ta-1' })
  const topicB = await rpc('chat.topic-create', { id: soloGroup.id, name: 'Topic Beta', clientRequestId: 'steer-tb-1' })
  fs.writeFileSync(controlFile(mobai.id, '.hold-user'), '1')
  const msgTopicA = await rpc('chat.send', { id: soloGroup.id, topicId: topicA.id, text: 'Working in Topic Alpha' })
  await f.until(async () => (await getMsg(soloGroup.id, msgTopicA.id))?.deliveries[0]?.status === 'running' ? true : null, 'msgTopicA running')
  const msgTopicB = await rpc('chat.send', { id: soloGroup.id, topicId: topicB.id, text: 'Message in Topic Beta', mode: 'steer' })
  assert.equal(msgTopicB.deliveries[0].steeredAt, undefined, 'Topic Beta must NOT steer Topic Alpha active turn')
  assert.equal(msgTopicB.deliveries[0].status, 'queued', 'Topic Beta stays queued')
  const crossTopicSteer = await rpc('chat.steer', { id: soloGroup.id, messageId: msgTopicB.id })
  assert.deepEqual(crossTopicSteer.steeredEmployeeIds, [], 'chat.steer must NOT cross topics')
  assert.match(crossTopicSteer.skipped[0]?.reason ?? '', /another topic/i)
  const sameTopicSteer = await rpc('chat.send', { id: soloGroup.id, topicId: topicA.id, text: 'Same-topic steer in Alpha', mode: 'steer' })
  assert.ok(sameTopicSteer.deliveries[0].steeredAt > 0, 'Same-topic steer MUST succeed')
  fs.rmSync(controlFile(mobai.id, '.hold-user'), { force: true })
  await f.until(async () => {
    const info = await rpc('session.info', { employee: mobai.id })
    const q = await rpc('session.queue', { employee: mobai.id })
    return !info?.busy && q.length === 0 ? true : null
  }, 'mobai idle after topic tests')

  // A5.6: Read-only channel rejects chat.steer
  const roChannel = await rpc('chat.create', { name: '只读播报频道', kind: 'channel', members: [mobai.id] })
  const chPost = await f.request(mobaiTok, 'chat.post', { id: roChannel.id, text: 'Channel broadcast update' })
  assert.ok(chPost.ok)
  await deny('chat.steer', { id: roChannel.id, messageId: chPost.data.id }, null, /channel/i)
  console.log('PASS A5: Turn 2+ startup gate, in-flight turn-end settlement, FIFO order, Forum Topics isolation & channel rejection verified')

  // --- PART B: REAL HIDDEN-WINDOW ELECTRON DESKTOP UI E2E (LIGHT + DARK SCREENSHOTS) ---
  await f.cli('settings', 'set', '--theme', 'white', '--language', 'zh-CN')
  await f.stop()

  const electronEnv = {
    ...f.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '900',
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE

  app = await electron.launch({
    executablePath: packaged ? desktopExecutable(packaged) : require('electron'),
    args: packaged ? [] : [root],
    env: electronEnv,
  })
  page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.setDefaultTimeout(25000)

  await page.locator('.message-sidebar').waitFor({ state: 'visible', timeout: 25000 })
  await page.evaluate((id) => window.agents.call('view.open', { kind: 'messages', chatId: id }), group.id)
  const groupView = page.locator(`.group-conversation[data-group-id="${group.id}"]`)
  await groupView.waitFor({ state: 'visible', timeout: 15000 })

  const composer = groupView.locator('.group-composer textarea')
  const composerSteerBtn = groupView.locator('[data-group-steer-send="true"]')

  // Hold all 3 members and send Message 1 via real composer + Enter
  for (const emp of [mobai, jizhou, jianbai]) fs.writeFileSync(controlFile(emp.id, '.hold-user'), '1')
  await composer.fill('太丑了，重做！')
  await composer.press('Enter')

  // Wait until all 3 capsules on the latest message are actively running
  await expect(groupView.locator('[data-group-situation-bar="true"]')).toBeVisible({ timeout: 20000 })
  const latestRunningCount = async () =>
    groupView.locator('.group-message.from-user').last().locator('[data-delivery-status="running"]').count()
  await expect.poll(latestRunningCount, { timeout: 20000 }).toBe(3)

  // Type Message 2 while all 3 are busy -> verify composer `立即追加` button appears and is enabled!
  await composer.fill('不要做太花哨，就是简单的一个背景模板，然后把文字放上去，重点强调举孝廉三个字。')
  await expect(composerSteerBtn).toBeVisible({ timeout: 10000 })
  await expect(composerSteerBtn).toBeEnabled()
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(outDir, `${tag}-01-light-composer-steer-ready.png`) })

  // Press Enter to queue Message 2 -> verify inline `立即追加` button appears right on queued Message 2!
  await composer.press('Enter')
  const queuedMsgBubble = groupView.locator('.group-message.from-user').last()
  await expect(queuedMsgBubble).toContainText('举孝廉', { timeout: 15000 })
  await expect(queuedMsgBubble.locator('[data-delivery-status="queued"]')).toHaveCount(3, { timeout: 15000 })
  const inlineSteerAll = queuedMsgBubble.locator('[data-receipt-steer-all="true"]')
  await expect(inlineSteerAll).toBeVisible({ timeout: 10000 })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(outDir, `${tag}-02-light-queued-message-with-steer.png`) })

  // Open Delivery Details popover -> verify per-member Steer & footer Steer queued
  await queuedMsgBubble.locator('.message-receipt').click()
  const detailsMenu = page.locator('.message-receipt-menu')
  await expect(detailsMenu).toBeVisible({ timeout: 8000 })
  await expect(detailsMenu.locator(`[data-receipt-steer-one="${mobai.id}"]`)).toBeVisible()
  await expect(detailsMenu.locator('[data-receipt-steer-footer="true"]')).toBeVisible()
  await page.waitForTimeout(180)
  await page.screenshot({ path: path.join(outDir, `${tag}-03-light-delivery-details-steer.png`) })

  // Steer 墨白 individually from popover
  await detailsMenu.locator(`[data-receipt-steer-one="${mobai.id}"]`).click()
  await expect(queuedMsgBubble.locator(`[data-receipt-capsule="${mobai.id}"][data-delivery-status="running"][data-delivery-steered="true"]`)).toBeVisible({
    timeout: 10000,
  })
  await expect(queuedMsgBubble.locator('[data-delivery-status="queued"]')).toHaveCount(2, { timeout: 10000 })

  // Close popover, then click inline `立即追加` button on Message 2 to steer remaining 2!
  await page.keyboard.press('Escape')
  await expect(detailsMenu).toBeHidden({ timeout: 6000 })
  await expect(inlineSteerAll).toBeVisible()
  await inlineSteerAll.click()
  await expect(queuedMsgBubble.locator('[data-delivery-status="running"][data-delivery-steered="true"]')).toHaveCount(3, {
    timeout: 12000,
  })
  await expect(inlineSteerAll).toBeHidden({ timeout: 10000 })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(outDir, `${tag}-04-light-after-steer-all-running.png`) })
  console.log('PASS B1: Light theme composer Steer, queued inline Steer & Delivery Details per-member Steer verified')

  // Switch to Dark theme (`midnight`) and verify direct Composer Steer + Dark queued Steer pill!
  await page.evaluate(() => window.agents.call('settings.set', { theme: 'midnight' }))
  await page.waitForTimeout(260)

  await composer.fill('字号放大一点，标题居中，留白多一些。')
  await expect(composerSteerBtn).toBeVisible({ timeout: 10000 })
  await expect(composerSteerBtn).toBeEnabled()
  await page.screenshot({ path: path.join(outDir, `${tag}-05-dark-composer-steer-ready.png`) })

  // Click composer `立即追加` directly -> Message 3 should NEVER queue, immediately running + steered!
  await composerSteerBtn.click()
  const directSteeredBubble = groupView.locator('.group-message.from-user').last()
  await expect(directSteeredBubble).toContainText('字号放大一点', { timeout: 15000 })
  await expect(directSteeredBubble.locator('[data-delivery-status="running"][data-delivery-steered="true"]')).toHaveCount(3, {
    timeout: 15000,
  })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(outDir, `${tag}-06-dark-direct-steered-message.png`) })

  // Also queue one message in Dark theme so we can visually inspect Dark queued Steer pill contrast!
  await composer.fill('最后再出一版黑白纯文字版本做备选。')
  await composer.press('Enter')
  const darkQueuedBubble = groupView.locator('.group-message.from-user').last()
  await expect(darkQueuedBubble).toContainText('黑白纯文字', { timeout: 15000 })
  await expect(darkQueuedBubble.locator('[data-receipt-steer-all="true"]')).toBeVisible({ timeout: 10000 })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(outDir, `${tag}-07-dark-queued-message-with-steer.png`) })

  // Promote dark queued message too, then test Live Peek Drawer direct steer + English narrow 680px composer geometry!
  await darkQueuedBubble.locator('[data-receipt-steer-all="true"]').click()
  await expect(darkQueuedBubble.locator('[data-delivery-status="running"][data-delivery-steered="true"]')).toHaveCount(3, {
    timeout: 12000,
  })

  // Open AgentLivePeekDrawer on running 墨白 and verify quick steer calls real session.steer!
  clearSteer(mobai.id)
  await darkQueuedBubble.locator(`[data-receipt-capsule="${mobai.id}"] .receipt-capsule-main`).click()
  const peekDrawer = page.locator(`[data-agent-peek-drawer="${mobai.id}"]`)
  await expect(peekDrawer).toBeVisible({ timeout: 8000 })
  await peekDrawer.locator('[data-peek-steer-input="true"]').fill('Live peek quick steer check')
  await peekDrawer.locator('[data-peek-steer-submit="true"]').click()
  await expect.poll(() => Boolean(readSteer(mobai.id)), { timeout: 10000 }).toBe(true)
  await page.keyboard.press('Escape')
  await expect(peekDrawer).toBeHidden({ timeout: 8000 })

  // Switch to Light English + Narrow 680px width while all 3 running -> verify Steer now + composer buttons have 0 clipping & 0 overflowX!
  await page.evaluate(() => window.agents.call('settings.set', { theme: 'white', language: 'en' }))
  await page.setViewportSize({ width: 680, height: 760 })
  await page.waitForTimeout(260)
  await composer.fill('Keep layout clean with bold title.')
  await expect(composerSteerBtn).toBeVisible({ timeout: 10000 })
  await expect(composerSteerBtn).toContainText('Steer now')
  const narrowMetrics = await page.evaluate(() => {
    const box = document.querySelector('.group-compose-box')
    const boxRect = box?.getBoundingClientRect()
    const steerBtn = document.querySelector('[data-group-steer-send="true"]')
    const sendBtn = document.querySelector('.group-send')
    const sRect = steerBtn?.getBoundingClientRect()
    const sendRect = sendBtn?.getBoundingClientRect()
    const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
    const clipped =
      !boxRect ||
      !sRect ||
      !sendRect ||
      sRect.left < boxRect.left - 1 ||
      sRect.right > boxRect.right + 1 ||
      sendRect.right > boxRect.right + 1 ||
      sRect.right > sendRect.left + 1
    return { overflowX, clipped, steerHeight: sRect?.height ?? 0, sendHeight: sendRect?.height ?? 0 }
  })
  assert.equal(narrowMetrics.overflowX, false, 'Narrow 680px view must not overflow horizontally')
  assert.equal(narrowMetrics.clipped, false, `Narrow 680px composer steer button clipped: ${JSON.stringify(narrowMetrics)}`)
  assert.ok(Math.abs(narrowMetrics.steerHeight - narrowMetrics.sendHeight) <= 1, `Steer and Send pill heights must align: ${JSON.stringify(narrowMetrics)}`)
  await page.screenshot({ path: path.join(outDir, `${tag}-08-light-en-narrow-680-steer.png`) })
  await composer.fill('')
  await page.setViewportSize({ width: 1440, height: 900 })

  for (const emp of [mobai, jizhou, jianbai]) fs.rmSync(controlFile(emp.id, '.hold-user'), { force: true })
  await expect(groupView.locator('[data-group-situation-bar="true"]')).toBeHidden({ timeout: 25000 })
  await expect(darkQueuedBubble.locator('[data-delivery-status="completed"][data-delivery-steered="true"]')).toHaveCount(3, {
    timeout: 20000,
  })
  console.log('PASS B2: Dark theme direct Composer Steer, Live Peek Drawer steer, EN narrow 680px alignment & clean turn completion verified')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
  console.log('ALL PASS: Group Chat Steer Core/CLI + Hidden Desktop UI E2E (Light & Dark, 0 paid calls, 0 errors)')
} finally {
  if (app) await app.close().catch(() => {})
  if (f) await f.close().catch(() => {})
}
