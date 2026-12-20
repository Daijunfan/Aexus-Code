// Round 6 Seat 02 regression suite: capture.view Cross-Scope Authorization Hardening (R6-SEC-02).
// Runs in an isolated temporary AEXUS_BOT_HOME and fake HOME with deterministic fixtures (0 paid model calls, 0 visible windows).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [${checks.length}] ${label}`)
}

const tempBoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r6-02-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempBoot, 'node_modules'), 'dir')

const isolatedHome = path.join(tempBoot, 'isolated-home')
fs.mkdirSync(isolatedHome, { recursive: true })

const tempDaemonEntry = path.join(tempBoot, 'daemon.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/daemon.ts')],
  outfile: tempDaemonEntry,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  packages: 'external',
  define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
  logLevel: 'silent',
})

const f = await fixtureCore(
  {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
  },
  tempDaemonEntry,
)

const rpc = async (cmd, args = {}, token = null) => {
  const res = await f.request(token, cmd, args)
  assert.ok(res.ok, `${cmd} failed: ${res.error}`)
  return res.data
}

const deny = async (cmd, args = {}, token = null, pattern = /Forbidden/i) => {
  const res = await f.request(token, cmd, args)
  assert.equal(res.ok, false, `${cmd} unexpectedly succeeded with ${JSON.stringify(args)}`)
  if (pattern) {
    assert.match(String(res.error), pattern, `Unexpected error for ${cmd} (${JSON.stringify(args)}): ${res.error}`)
  }
  return String(res.error)
}

const readCaptureCount = () => {
  const indexFile = path.join(f.env.AEXUS_BOT_HOME, 'captures', 'index.json')
  if (!fs.existsSync(indexFile)) return 0
  const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
  return Array.isArray(parsed?.records) ? parsed.records.length : 0
}

try {
  // =========================================================================
  // 1. Seed Secretary, Governor, Manager A (+ Employee A & Group A), and
  //    unrelated Manager B (+ Employee B & Private Group B), plus Channels A/B
  // =========================================================================
  const secretary = await f.create('R6S02 Secretary', 'secretary')
  const governor = await f.create('R6S02 Governor', 'governor')
  const managerA = await f.create('R6S02 Manager A', 'manager')
  const managerB = await f.create('R6S02 Manager B', 'manager')

  const secTok = await f.token(secretary.id)
  const govTok = await f.token(governor.id)
  const mgrATok = await f.token(managerA.id)
  const mgrBTok = await f.token(managerB.id)

  const employeeA = await rpc(
    'card.create',
    {
      title: 'R6S02 Employee A',
      managementRole: 'employee',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
    },
    mgrATok,
  )
  await f.ready(employeeA.id)
  const empATok = await f.token(employeeA.id)

  const employeeB = await rpc(
    'card.create',
    {
      title: 'R6S02 Employee B',
      managementRole: 'employee',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
    },
    mgrBTok,
  )
  await f.ready(employeeB.id)

  const groupA = await rpc(
    'chat.create',
    {
      name: 'Manager A Team Group',
      members: [managerA.id, employeeA.id],
    },
    mgrATok,
  )
  const groupAMsg = 'GROUP_A_AUTHORIZED_STATUS_UPDATE_101'
  await rpc(
    'chat.post',
    {
      id: groupA.id,
      text: groupAMsg,
      kind: 'summary',
      clientMessageId: 'r6-s02-group-a-msg-1',
    },
    mgrATok,
  )

  const groupB = await rpc(
    'chat.create',
    {
      name: 'Private Group B Confidential',
      members: [managerB.id, employeeB.id],
    },
    mgrBTok,
  )
  const groupBSecret = 'TOP_SECRET_PRIVATE_GROUP_B_PAYLOAD_999'
  await rpc(
    'chat.post',
    {
      id: groupB.id,
      text: groupBSecret,
      kind: 'summary',
      clientMessageId: 'r6-s02-group-b-msg-1',
    },
    mgrBTok,
  )

  // Seed Channel A (authorized to Manager A) and Channel B (unauthorized to Manager A)
  const srcA = await rpc(
    'channel.source-add',
    {
      plugin: 'telegram',
      targetId: 'r6-s02-ch-a',
      locator: 'r6_s02_channel_a',
      name: 'Authorized Channel A',
    },
    secTok,
  )
  await rpc('channel.publish', {
    sourceId: srcA.id,
    externalId: 'ch-a-post-1',
    publishedAt: Date.now() - 30_000,
    authorName: 'Channel A Author',
    title: 'Authorized Channel A Release',
    body: 'Authorized channel content for Manager A.',
  })
  await rpc(
    'governance.matrix',
    {
      operation: 'grant',
      employee: managerA.id,
      module: 'channel',
      resourceId: srcA.channelId,
    },
    secTok,
  )

  const srcB = await rpc(
    'channel.source-add',
    {
      plugin: 'x',
      targetId: 'r6s02chb',
      locator: 'r6s02chb',
      name: 'Confidential Channel B',
    },
    secTok,
  )
  assert.notEqual(srcB.channelId, srcA.channelId, 'Channel B must be an independent News Channel from Channel A')
  await rpc('channel.publish', {
    sourceId: srcB.id,
    externalId: 'ch-b-post-1',
    publishedAt: Date.now() - 20_000,
    authorName: 'Channel B Author',
    title: 'Confidential Channel B Post',
    body: 'TOP_SECRET_CHANNEL_B_CONTENT_888',
  })

  pass('Seeded Secretary, Governor, Manager A (Employee A, Group A, Channel A), and unrelated Manager B (Employee B, Private Group B, Channel B)')

  // =========================================================================
  // 2. Reject non-admin global views ('news', 'library', 'messages', 'hosts')
  //    and missing/whitespace targetId on ('employee', 'group', 'channel')
  // =========================================================================
  const capturesBeforeDenied = readCaptureCount()

  // Regular employee cannot call capture.view at all
  await deny('capture.view', { view: 'group', targetId: groupA.id }, empATok, /Forbidden/i)

  for (const [roleLabel, tok] of [
    ['Manager A', mgrATok],
    ['Governor', govTok],
  ]) {
    // Global views including 'news' (with or without targetId) require Secretary or User
    await deny('capture.view', { view: 'news' }, tok, /Secretary or User authority/i)
    await deny('capture.view', { view: 'news', targetId: srcA.channelId }, tok, /Secretary or User authority/i)
    await deny('capture.view', { view: 'library' }, tok, /Secretary or User authority/i)
    await deny('capture.view', { view: 'messages' }, tok, /Secretary or User authority/i)
    await deny('capture.view', { view: 'hosts' }, tok, /Secretary or User authority/i)

    // Omitted or whitespace-only targetId on 'employee' | 'group' | 'channel' must never fall through to global summary
    for (const scopedView of ['employee', 'group', 'channel']) {
      const errMissing = await deny('capture.view', { view: scopedView }, tok, /Forbidden.*targetId/i)
      assert.equal(errMissing.includes(secretary.cwd ?? 'NEVER'), false, `${roleLabel} error must not leak cwd`)

      const errBlank = await deny('capture.view', { view: scopedView, targetId: '   ' }, tok, /Forbidden.*targetId/i)
      assert.equal(errBlank.includes(secretary.cwd ?? 'NEVER'), false, `${roleLabel} blank-target error must not leak cwd`)
    }

    // Custom rectangular region crop remains restricted to Secretary / User
    await deny(
      'capture.view',
      { view: 'employee', targetId: employeeA.id, region: { x: 0, y: 0, width: 200, height: 120 } },
      tok,
      /region capture requires Secretary or User authority/i,
    )
  }

  assert.equal(
    readCaptureCount(),
    capturesBeforeDenied,
    'Rejected non-admin capture.view calls must persist zero capture records',
  )
  pass('Non-admin Manager A & Governor rejected on view=news, global views, region crops, and missing/blank targetId with zero persisted captures')

  // =========================================================================
  // 3. Reject cross-scope group, employee, and channel targets for Manager A
  // =========================================================================
  const errCrossGroupMgr = await deny(
    'capture.view',
    { view: 'group', targetId: groupB.id },
    mgrATok,
    /Forbidden.*not a member of this chat group/i,
  )
  assert.equal(
    errCrossGroupMgr.includes(groupBSecret),
    false,
    'Cross-group rejection must never leak Private Group B messages',
  )

  // Non-member Governor is also not an appAdministrator and cannot capture Private Group B without membership
  const errCrossGroupGov = await deny(
    'capture.view',
    { view: 'group', targetId: groupB.id },
    govTok,
    /Forbidden.*not a member of this chat group/i,
  )
  assert.equal(errCrossGroupGov.includes(groupBSecret), false)

  // Non-existent group throws unknown chat group error
  await deny(
    'capture.view',
    { view: 'group', targetId: 'cg_00000000-0000-0000-0000-000000000000' },
    mgrATok,
    /Unknown chat group/i,
  )

  // Manager A cannot capture peer Manager B, Governor, or Secretary via view='employee'
  for (const outOfScopeEmp of [managerB, governor, secretary]) {
    await deny(
      'capture.view',
      { view: 'employee', targetId: outOfScopeEmp.id },
      mgrATok,
      /Forbidden.*subordinates within your management scope/i,
    )
  }

  // Manager A cannot capture unauthorized Channel B via view='channel'
  const errUnauthChannel = await deny(
    'capture.view',
    { view: 'channel', targetId: srcB.channelId },
    mgrATok,
    /Channel access required/i,
  )
  assert.equal(errUnauthChannel.includes('TOP_SECRET_CHANNEL_B_CONTENT_888'), false)

  assert.equal(
    readCaptureCount(),
    capturesBeforeDenied,
    'Cross-scope group/employee/channel rejections must persist zero capture records',
  )
  pass('Manager A (and non-member Governor) blocked from Private Group B, out-of-scope supervisors, and unauthorized Channel B without leaking data')

  // =========================================================================
  // 4. Verify Manager A succeeds on authorized Group A, subordinate Employee A,
  //    and authorized Channel A, and Secretary/Operator global capture.view works
  // =========================================================================
  const mgrGroupACap = await rpc(
    'capture.view',
    {
      view: 'group',
      targetId: groupA.id,
      annotation: 'Manager A authorized Group A snapshot',
      sendTo: { conversation: `group:${groupA.id}`, clientMessageId: 'r6-s02-mgrA-groupA-cap' },
    },
    mgrATok,
  )
  assert.equal(mgrGroupACap.offscreen, true)
  assert.equal(mgrGroupACap.foregroundUntouched, true)
  assert.equal(mgrGroupACap.deepLink?.kind, 'group-chat')
  assert.equal(mgrGroupACap.deepLink?.groupId, groupA.id)
  assert.equal(mgrGroupACap.delivered?.conversation, `group:${groupA.id}`)
  assert.ok(fs.existsSync(mgrGroupACap.filePath))
  assert.ok(fs.readFileSync(mgrGroupACap.filePath).subarray(0, 8).equals(PNG_MAGIC))
  assert.deepEqual(mgrGroupACap.card?.metrics, [{ label: '群聊消息', value: '1' }])

  const mgrEmpACap = await rpc(
    'capture.view',
    {
      view: 'employee',
      targetId: employeeA.id,
      theme: 'dark',
    },
    mgrATok,
  )
  assert.equal(mgrEmpACap.offscreen, true)
  assert.equal(mgrEmpACap.foregroundUntouched, true)
  assert.equal(mgrEmpACap.state?.employeeId, employeeA.id)
  assert.ok(fs.readFileSync(mgrEmpACap.filePath).subarray(0, 8).equals(PNG_MAGIC))

  const mgrChACap = await rpc(
    'capture.view',
    {
      view: 'channel',
      targetId: srcA.channelId,
    },
    mgrATok,
  )
  assert.equal(mgrChACap.offscreen, true)
  assert.equal(mgrChACap.foregroundUntouched, true)
  assert.equal(mgrChACap.deepLink?.kind, 'channel-post')
  assert.equal(mgrChACap.deepLink?.channelId, srcA.channelId)
  assert.ok(fs.readFileSync(mgrChACap.filePath).subarray(0, 8).equals(PNG_MAGIC))

  // Secretary can capture global views ('news', 'library' with region crop, global 'employee' summary) AND Private Group B
  const secNewsCap = await rpc('capture.view', { view: 'news', theme: 'dark' }, secTok)
  assert.equal(secNewsCap.offscreen, true)
  assert.equal(secNewsCap.foregroundUntouched, true)
  assert.ok(fs.readFileSync(secNewsCap.filePath).subarray(0, 8).equals(PNG_MAGIC))

  const secLibraryRegionCap = await rpc(
    'capture.view',
    {
      view: 'library',
      region: { x: 12, y: 12, width: 360, height: 200 },
    },
    secTok,
  )
  assert.equal(secLibraryRegionCap.width, 360)
  assert.equal(secLibraryRegionCap.height, 200)
  assert.ok(fs.readFileSync(secLibraryRegionCap.filePath).subarray(0, 8).equals(PNG_MAGIC))

  const secGlobalSummaryCap = await rpc('capture.view', { view: 'employee' }, secTok)
  assert.equal(secGlobalSummaryCap.offscreen, true)
  assert.ok(fs.readFileSync(secGlobalSummaryCap.filePath).subarray(0, 8).equals(PNG_MAGIC))

  const secGroupBCap = await rpc('capture.view', { view: 'group', targetId: groupB.id }, secTok)
  assert.equal(secGroupBCap.offscreen, true)
  assert.equal(secGroupBCap.deepLink?.groupId, groupB.id)

  // Real User (Operator, token=null) can also capture global views and Private Group B
  const opNewsCap = await rpc('capture.view', { view: 'news' }, null)
  assert.equal(opNewsCap.offscreen, true)
  assert.ok(fs.readFileSync(opNewsCap.filePath).subarray(0, 8).equals(PNG_MAGIC))

  const opGroupBCap = await rpc('capture.view', { view: 'group', targetId: groupB.id }, null)
  assert.equal(opGroupBCap.offscreen, true)
  assert.equal(opGroupBCap.deepLink?.groupId, groupB.id)

  pass('Authorized Manager A captures (Group A, Employee A, Channel A) and Secretary/Operator global & cross-group captures succeeded')

  // Wait for any background group awareness deliveries to settle before clean daemon shutdown
  await f.until(async () => {
    const live = await rpc('session.list', { live: true })
    return Array.isArray(live) && live.every((s) => !s.busy)
  }, 'all sessions idle before shutdown')

  console.log(`\nALL ${checks.length} SEAT-02 ROUND-6 CAPTURE.VIEW AUTHZ CHECKS PASSED`)
} finally {
  await f.close().catch(() => {})
  fs.rmSync(tempBoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
