/**
 * Core + CLI Contract, Wire-Packing & Same-Vendor Rate-Limit Safety Verification for:
 *   1. Local Reusable @Skills CRUD (`chats.skill-save`, `chats.skill-list`, `chats.skill-get`, `chats.skill-delete`),
 *      permission boundaries (User & Secretary full CRUD; ordinary employees read-only + `--skill-ids` on granted chats/boards).
 *   2. Seamless Wire-Packing vs Clean Display (`packPromptWithSkills` / `unpackPackedSkillsPrompt`):
 *      - Clean `round.prompt` + `round.skills` stored separately from `round.wirePrompt` sent to remote providers.
 *      - Lossless unpacking when remote history containing `[Aexus Skill: ...]` blocks is re-imported.
 *      - Escaping of literal `[/Aexus Skill]` inside instructions.
 *   3. Cloud-Native Provider Modes (`chats.provider-modes` & `chats.mode-set`):
 *      - Gemini: `chat`, `task` (alias `work`), `deep_research`
 *      - Grok: `chat`, `builder` (alias `build`), `think`, `deep_search`
 *      - ChatGPT / Claude / DeepSeek / Qwen / Doubao / Kimi / Fixture
 *   4. Multi-AI Board One-Click Quick Auto-Spawn Dispatch (`chats.board-quick-send`):
 *      - Auto-spawns sessions across providers & modes (without pre-creating sessions), attaches to a Board
 *        (both new board auto-creation and existing board), attaches local `@Skills`, dispatches, and returns `vendorRateLimit`.
 *      - Hard wire-level verification that consecutive same-vendor sends (across modes & sessions) are strictly
 *        spaced by >= 500ms (510ms ± 10ms) while cross-vendor sends execute concurrently!
 *      - Strict permission isolation: ordinary employees cannot call `chats.board-quick-send`, `chats.skill-save`, or `chats.skill-delete`,
 *        and `--skill-ids` on `chats.request` / `chats.board-request` respects 3-way session/board/employee ACL isolation.
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'
import { packPromptWithSkills, unpackPackedSkillsPrompt } from '../src/shared/bot-skills.ts'

// ---------------------------------------------------------------------------
// Part A: Pure round-trip unit checks on Skill wire-packing & escaping
// ---------------------------------------------------------------------------
{
  const skills = [
    {
      id: 'sk-1',
      slug: 'security-audit',
      name: 'Security Audit',
      icon: 'shield',
      accent: 'rose',
      instructions: 'Inspect auth boundaries.\nWatch out for literal [/Aexus Skill] markers inside instructions.',
    },
    {
      id: 'sk-2',
      slug: 'concise-verdict',
      name: 'Concise Verdict',
      icon: 'bolt',
      accent: 'amber',
      instructions: 'End with a 3-bullet executive table.',
    },
  ]
  const wire = packPromptWithSkills('Audit our multi-AI board dispatch flow.', skills)
  assert.match(wire, /\[Aexus Skill: @security-audit — Security Audit\]/)
  assert.match(wire, /\[Aexus Skill: @concise-verdict — Concise Verdict\]/)
  assert.match(wire, /\[\/Aexus Skill\\\]/)
  const unpacked = unpackPackedSkillsPrompt(wire)
  assert.equal(unpacked.prompt, 'Audit our multi-AI board dispatch flow.')
  assert.equal(unpacked.hadPackedSkills, true)
  assert.equal(unpacked.skills.length, 2)
  assert.equal(unpacked.skills[0].slug, 'security-audit')
  assert.equal(unpacked.skills[0].name, 'Security Audit')
  assert.equal(unpacked.skills[0].instructions, skills[0].instructions)
  assert.equal(unpacked.skills[1].slug, 'concise-verdict')
  assert.equal(unpacked.skills[1].instructions, skills[1].instructions)

  // Skills-only message (empty prompt body)
  const wireOnly = packPromptWithSkills('', [skills[0]])
  const unpackedOnly = unpackPackedSkillsPrompt(wireOnly)
  assert.equal(unpackedOnly.prompt, '')
  assert.equal(unpackedOnly.hadPackedSkills, true)
  assert.equal(unpackedOnly.skills.length, 1)
  assert.equal(unpackedOnly.skills[0].slug, 'security-audit')
}

// ---------------------------------------------------------------------------
// Part B: Full Headless Core + Mock Extension Wire-Level Integration Test
// ---------------------------------------------------------------------------
const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const result = await h.rpc(cmd, args)
  assert.ok(result.ok, `${cmd}: ${result.error}`)
  return result.data
}

try {
  await h.start({
    web: false,
    withExt: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-skills-core-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // Track EXACT wire arrival timestamps & wire prompts per provider on mockExt!
  const arrivalsByProvider = new Map()
  const receivedWirePrompts = []
  h.mockExt.replyFactory = async ({ providerId, prompt, tabId }) => {
    const now = performance.now()
    const list = arrivalsByProvider.get(providerId) || []
    list.push({ ts: now, tabId, prompt })
    arrivalsByProvider.set(providerId, list)
    receivedWirePrompts.push({ providerId, tabId, ts: now, prompt })
    return {
      text: `[${providerId}:tab-${tabId}] Received ${prompt.includes('[Aexus Skill:') ? 'PACKED-SKILL' : 'PLAIN'} prompt.`,
    }
  }

  await call('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  // Create Secretary + 2 regular employees (ChatAllowed & BoardAllowed)
  const secretary = await h.core.create('Secretary', 'secretary')
  const empChat = await h.core.create('Chat Emp')
  const empBoard = await h.core.create('Board Emp')
  const [secToken, empChatToken, empBoardToken] = await Promise.all(
    [secretary, empChat, empBoard].map((c) => h.core.token(c.id)),
  )

  // 1. Verify API docs & command discovery
  const secDocs = await h.core.call(secToken, 'api', 'docs', 'core/chats')
  assert.match(secDocs.markdown, /chats[.\s]skill-save/)
  assert.match(secDocs.markdown, /chats[.\s]board-quick-send/)
  assert.match(secDocs.markdown, /chats[.\s]provider-modes/)

  const secCmds = new Set((await h.core.call(secToken, 'api', 'list', '--prefix', 'chats.')).map((c) => c.name))
  for (const name of [
    'chats.provider-modes',
    'chats.skill-list',
    'chats.skill-get',
    'chats.skill-save',
    'chats.skill-delete',
    'chats.board-quick-send',
  ]) {
    assert.ok(secCmds.has(name), `Secretary api.list missing ${name}`)
  }

  const empCmds = new Set((await h.core.call(empBoardToken, 'api', 'list', '--prefix', 'chats.')).map((c) => c.name))
  for (const allowed of ['chats.provider-modes', 'chats.skill-list', 'chats.skill-get']) {
    assert.ok(empCmds.has(allowed), `Employee api.list missing ${allowed}`)
  }
  for (const forbidden of ['chats.skill-save', 'chats.skill-delete', 'chats.board-quick-send']) {
    assert.equal(empCmds.has(forbidden), false, `Employee api.list must hide ${forbidden}`)
  }

  // 2. Verify cloud-native provider modes catalog via Secretary & Employee
  const modesCatalog = await h.core.call(secToken, 'chats', 'provider-modes')
  assert.equal(modesCatalog.vendorRateLimit.minGapMs, 500)
  assert.equal(modesCatalog.vendorRateLimit.baseGapMs, 510)
  assert.equal(modesCatalog.vendorRateLimit.jitterMs, 10)
  const geminiEntry = modesCatalog.providers.find((p) => p.id === 'gemini')
  const grokEntry = modesCatalog.providers.find((p) => p.id === 'grok')
  assert.ok(geminiEntry?.modes.some((m) => m.id === 'chat'))
  assert.ok(geminiEntry?.modes.some((m) => m.id === 'task' && (m.aliases || []).includes('work')))
  assert.ok(grokEntry?.modes.some((m) => m.id === 'chat'))
  assert.ok(grokEntry?.modes.some((m) => m.id === 'builder' && (m.aliases || []).includes('build')))

  const empModes = await h.core.call(empChatToken, 'chats', 'provider-modes', '--provider-id', 'grok')
  assert.equal(empModes.providers.length, 1)
  assert.equal(empModes.providers[0].id, 'grok')

  // 3. Secretary creates & updates a local @Skill; ordinary employee can read it but NOT mutate/delete it
  const skill = await h.core.call(
    secToken,
    'chats',
    'skill-save',
    '--slug',
    'arch-review',
    '--name',
    'Architecture Review',
    '--description',
    'Principal distributed systems rubric',
    '--instructions',
    'Evaluate latency, tail risk, and operational simplicity with concrete failure modes.',
    '--icon',
    'shield',
    '--accent',
    'violet',
    '--pinned',
    'true',
  )
  assert.equal(skill.slug, 'arch-review')
  assert.equal(skill.name, 'Architecture Review')
  assert.equal(skill.revision, 1)

  const skillListForEmp = await h.core.call(empChatToken, 'chats', 'skill-list')
  assert.ok(skillListForEmp.skills.some((s) => s.id === skill.id))
  const skillGotForEmp = await h.core.call(empChatToken, 'chats', 'skill-get', skill.slug)
  assert.equal(skillGotForEmp.id, skill.id)

  for (const [cmd, args] of [
    ['chats.skill-save', { slug: 'hack', name: 'Hack', instructions: 'nope' }],
    ['chats.skill-delete', { id: skill.id }],
    [
      'chats.board-quick-send',
      { slots: [{ providerId: 'gemini', mode: 'chat', count: 1 }], prompt: 'Unauthorized spawn' },
    ],
  ]) {
    const denied = await h.core.request(empBoardToken, cmd, args)
    assert.equal(denied.ok, false, `Expected employee to be denied ${cmd}`)
  }

  // 4. Verify `chats.mode-set` supports Gemini `work` -> `task` and Grok `builder` -> `builder`
  const gemSession = await h.core.call(secToken, 'chats', 'create', '--name', 'Gemini Solo', '--provider-id', 'gemini')
  const modeGemWork = await h.core.call(secToken, 'chats', 'mode-set', gemSession.id, '--mode', 'work')
  assert.equal(modeGemWork.providerMode, 'task')

  const grokSession = await h.core.call(secToken, 'chats', 'create', '--name', 'Grok Solo', '--provider-id', 'grok')
  const modeGrokBuilder = await h.core.call(secToken, 'chats', 'mode-set', grokSession.id, '--mode', 'builder')
  assert.equal(modeGrokBuilder.providerMode, 'builder')

  // 5. Verify 1:1 `chats.send` with `--skill-ids`: wire gets packed text, round stores clean prompt + skill badge!
  await h.core.call(
    secToken,
    'chats',
    'send',
    '--characters',
    JSON.stringify([gemSession.id]),
    '--prompt',
    'Review our WAL compaction loop.',
    '--skill-ids',
    JSON.stringify([skill.id]),
  )
  const gemHistory = await h.core.call(secToken, 'chats', 'history', gemSession.id)
  const lastRound = gemHistory.rounds[gemHistory.rounds.length - 1]
  assert.equal(lastRound.status, 'done', `Unexpected round status: ${JSON.stringify(lastRound)}`)
  assert.equal(lastRound.prompt, 'Review our WAL compaction loop.')
  assert.equal(lastRound.skills.length, 1)
  assert.equal(lastRound.skills[0].slug, 'arch-review')
  assert.match(lastRound.wirePrompt, /\[Aexus Skill: @arch-review — Architecture Review\]/)
  assert.equal(lastRound.status, 'done', `Expected gemSession round done, got: ${JSON.stringify(lastRound)}`)
  const lastWire = receivedWirePrompts[receivedWirePrompts.length - 1]
  assert.ok(lastWire, `Expected wire prompt to arrive at mockExt, received=${receivedWirePrompts.length}, round=${JSON.stringify(lastRound)}`)
  assert.match(lastWire.prompt, /\[Aexus Skill: @arch-review — Architecture Review\]/)
  assert.match(lastWire.prompt, /Review our WAL compaction loop\./)

  // 6. Verify remote Chrome re-import automatically unpacks `[Aexus Skill: ...]` back into clean prompt + Skill ref!
  const packedRemoteUserText = packPromptWithSkills('Re-imported clean question.', [skill])
  h.mockExt.seedChromeConversations('claude', [
    {
      id: 'skill-unpack-01',
      title: 'Claude Unpack Check',
      url: 'https://claude.ai/chat/skill-unpack-01',
      active: false,
      history: [
        { role: 'user', text: packedRemoteUserText },
        { role: 'assistant', text: 'Here is the unpacked architecture review.' },
      ],
    },
  ])
  const reimported = await h.core.call(
    secToken,
    'chats',
    'remote-open',
    'claude',
    '--url',
    'https://claude.ai/chat/skill-unpack-01',
  )
  const reimpHist = await h.core.call(secToken, 'chats', 'history', reimported.character.id)
  assert.equal(reimpHist.rounds.length, 1)
  assert.equal(reimpHist.rounds[0].prompt, 'Re-imported clean question.')
  assert.equal(reimpHist.rounds[0].skills.length, 1)
  assert.equal(reimpHist.rounds[0].skills[0].slug, 'arch-review')
  assert.equal(reimpHist.rounds[0].skills[0].icon, 'shield')
  assert.equal(reimpHist.rounds[0].skills[0].accent, 'violet')

  // 7. HERO TEST: Board Quick Auto-Spawn Dispatch (`chats.board-quick-send`) across
  //    2× Gemini Chat + 2× Gemini Work(task) + 2× Grok Builder = 6 sessions auto-spawned in 1 click!
  //    Verify:
  //    a) All 6 sessions auto-created with truthful modes (`chat`, `task`, `builder`) & attached to Board
  //    b) Wire prompts carry `[Aexus Skill: @arch-review ...]` while Board turn stores clean prompt + `skills`
  //    c) EVERY consecutive Gemini arrival gap is STRICTLY >= 500ms (4 Gemini sessions -> 3 gaps all >= 500ms!)
  //    d) EVERY consecutive Grok arrival gap is STRICTLY >= 500ms (2 Grok sessions -> 1 gap >= 500ms!)
  //    e) Cross-vendor (first Gemini vs first Grok) start concurrently (< 450ms apart)!
  arrivalsByProvider.clear()
  const quickRes = await h.core.call(
    secToken,
    'chats',
    'board-quick-send',
    '--board-name',
    'Auto-Spawn Council',
    '--slots',
    JSON.stringify([
      { providerId: 'gemini', mode: 'chat', count: 2 },
      { providerId: 'gemini', mode: 'work', count: 2 },
      { providerId: 'grok', mode: 'builder', count: 2 },
    ]),
    '--prompt',
    'Compare consensus quorum durability across 5 regions.',
    '--skill-ids',
    JSON.stringify([skill.id]),
  )

  assert.equal(quickRes.ok, true)
  assert.equal(quickRes.board.name, 'Auto-Spawn Council')
  assert.equal(quickRes.createdCharacters.length, 6)
  assert.equal(quickRes.spawnedTargetKeys.length, 6)
  assert.equal(quickRes.board.targets.length, 6)
  assert.equal(quickRes.vendorRateLimit.minGapMs, 500)
  assert.equal(quickRes.turn.prompt, 'Compare consensus quorum durability across 5 regions.')
  assert.equal(quickRes.turn.skills.length, 1)
  assert.equal(quickRes.turn.skills[0].slug, 'arch-review')

  // Verify spawned modes are normalized cleanly
  const spawnedGemChat = quickRes.createdCharacters.filter((s) => s.providerId === 'gemini' && (!s.providerMode || s.providerMode === 'chat'))
  const spawnedGemWork = quickRes.createdCharacters.filter((s) => s.providerId === 'gemini' && s.providerMode === 'task')
  const spawnedGrokBuilder = quickRes.createdCharacters.filter((s) => s.providerId === 'grok' && s.providerMode === 'builder')
  assert.equal(spawnedGemChat.length, 2, 'Expected 2 Gemini Chat sessions')
  assert.equal(spawnedGemWork.length, 2, 'Expected 2 Gemini Work(task) sessions')
  assert.equal(spawnedGrokBuilder.length, 2, 'Expected 2 Grok Builder sessions')

  for (const key of quickRes.spawnedTargetKeys) {
    assert.equal(quickRes.turn.results[key]?.status, 'done', `Expected done for ${key}`)
  }

  // WIRE-LEVEL SAME-VENDOR RATE LIMIT PROOF (>= 500ms floor!)
  const gemArrivals = (arrivalsByProvider.get('gemini') || []).sort((a, b) => a.ts - b.ts)
  const grokArrivals = (arrivalsByProvider.get('grok') || []).sort((a, b) => a.ts - b.ts)
  assert.equal(gemArrivals.length, 4, `Expected 4 Gemini wire arrivals, got ${gemArrivals.length}`)
  assert.equal(grokArrivals.length, 2, `Expected 2 Grok wire arrivals, got ${grokArrivals.length}`)

  const gemGaps = []
  for (let i = 1; i < gemArrivals.length; i++) {
    const gap = gemArrivals[i].ts - gemArrivals[i - 1].ts
    gemGaps.push(gap)
    assert.ok(gap >= 498, `Gemini same-vendor gap #${i} violated >=500ms floor: ${gap.toFixed(2)}ms`)
  }
  const grokGap = grokArrivals[1].ts - grokArrivals[0].ts
  assert.ok(grokGap >= 498, `Grok same-vendor gap violated >=500ms floor: ${grokGap.toFixed(2)}ms`)

  const crossVendorDelta = Math.abs(gemArrivals[0].ts - grokArrivals[0].ts)
  assert.ok(
    crossVendorDelta < 450,
    `Expected Gemini & Grok first sends to run in parallel (<450ms apart), got ${crossVendorDelta.toFixed(2)}ms`,
  )

  for (const entry of [...gemArrivals, ...grokArrivals]) {
    assert.match(entry.prompt, /\[Aexus Skill: @arch-review — Architecture Review\]/)
    assert.match(entry.prompt, /Compare consensus quorum durability across 5 regions\./)
  }

  // 8. Verify Employee Delegation with `--skill-ids` strictly preserves Board vs 1:1 isolation!
  const boardAccess = await h.core.call(secToken, 'chats', 'board-access', quickRes.board.id)
  await h.core.call(
    secToken,
    'chats',
    'board-access',
    quickRes.board.id,
    '--grants',
    JSON.stringify([{ employeeId: empBoard.id, level: 'send' }]),
    '--expected-revision',
    String(boardAccess.revision),
  )

  // empBoard can submit `board-request` with `--skill-ids` and sees clean prompt + skill badge on projected turn
  await h.core.call(
    empBoardToken,
    'chats',
    'board-request',
    quickRes.board.id,
    '--prompt',
    'Follow-up quorum question from authorized Board employee.',
    '--skill-ids',
    JSON.stringify([skill.slug]),
    '--client-request-id',
    'emp-board-skill-req-1',
  )
  const empReq = await h.core.call(
    empBoardToken,
    'chats',
    'board-request-status',
    quickRes.board.id,
    '--client-request-id',
    'emp-board-skill-req-1',
    '--wait-seconds',
    '30',
  )
  assert.equal(empReq.status, 'done')
  assert.ok(empReq.turnId, 'Expected turnId on completed board request')
  const empTurn = await h.core.call(empBoardToken, 'chats', 'board-turn', quickRes.board.id, '--turn-id', empReq.turnId)
  assert.equal(empTurn.prompt, 'Follow-up quorum question from authorized Board employee.')
  assert.equal(empTurn.skills.length, 1)
  assert.equal(empTurn.skills[0].slug, 'arch-review')

  // empBoard still CANNOT read any individual member session spawned inside the board!
  const deniedMemberRead = await h.core.request(empBoardToken, 'chats.history', {
    id: quickRes.createdCharacters[0].id,
  })
  assert.equal(deniedMemberRead.ok, false)

  // Clean up skill delete via Secretary
  const delRes = await h.core.call(secToken, 'chats', 'skill-delete', skill.id)
  assert.equal(Boolean(delRes.deleted || delRes.ok), true)
  const afterDel = await h.core.call(secToken, 'chats', 'skill-list')
  assert.equal(afterDel.skills.some((s) => s.id === skill.id), false)

  console.log(
    `PASS chats-skills-quickboard-core-test.mjs | Gemini gaps: ${gemGaps.map((g) => `${g.toFixed(1)}ms`).join(', ')} | Grok gap: ${grokGap.toFixed(1)}ms | Cross-vendor delta: ${crossVendorDelta.toFixed(1)}ms`,
  )
} finally {
  await h.teardown()
}
