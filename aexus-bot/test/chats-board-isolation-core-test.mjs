/**
 * Core + CLI Contract & Security Isolation Verification for:
 *   1. Secretary full Web AI & Multi-AI Board CLI parity (create, remote-open-batch, delete single & batch,
 *      board-save, board-member-add/remove, board-send, board-history, board-turn, board-synthesize, board-delete)
 *   2. API documentation availability (`api.docs core/chats` + `api.list`)
 *   3. Strict isolation between 1:1 Web AI session grants (`chats.access`), Multi-AI Board grants (`chats.board-access`),
 *      and private employee sessions (`direct.*` / `session.*`):
 *      - Holding 1:1 `send` grants on ALL member sessions inside Board B grants ZERO access to Board B.
 *      - Holding `read`/`send` grant on Board B grants ZERO access to individual 1:1 sessions (including members of B)
 *        and ZERO access to other private employees.
 */
import assert from 'node:assert/strict'
import { fixtureCore } from './fixtures/headless-core.mjs'

const f = await fixtureCore({ AEXUS_BOT_CHATS_FIXTURE: '1', AEXUS_BOT_CHATS_DISABLE_EXT: '1' })
const admin = (...args) => f.cli('chats', ...args)
const cli = (token, ...args) => f.call(token, 'chats', ...args)

const denyChats = async (token, cmd, args, pattern) => {
  const reply = await f.request(token, 'chats.' + cmd, args)
  assert.equal(reply.ok, false, `Expected chats.${cmd} to be denied`)
  assert.match(reply.error, pattern, `Unexpected error for chats.${cmd}: ${reply.error}`)
}

const denyCmd = async (token, cmd, args) => {
  const reply = await f.request(token, cmd, args)
  assert.equal(reply.ok, false, `Expected ${cmd} to be denied`)
}

try {
  // 1. Create Secretary + 4 regular employees (chat-only, board-reader, board-sender, private-peer)
  const secretary = await f.create('Secretary', 'secretary')
  const empChatOnly = await f.create('ChatOnly Emp')
  const empBoardReader = await f.create('BoardReader Emp', 'manager')
  const empBoardSender = await f.create('BoardSender Emp')
  const empPrivatePeer = await f.create('PrivatePeer Emp')

  const [secToken, chatOnlyToken, boardReaderToken, boardSenderToken] = await Promise.all(
    [secretary, empChatOnly, empBoardReader, empBoardSender].map((c) => f.token(c.id)),
  )

  // Verify Secretary can read `core/chats` documentation and sees all Web AI + Board commands in api.list!
  const secDocs = await f.call(secToken, 'api', 'docs', 'core/chats')
  assert.match(secDocs.markdown, /chats\.remote-open-batch/)
  assert.match(secDocs.markdown, /chats[.\s]board-send/)
  assert.match(secDocs.markdown, /chats[.\s]board-turn-save/)
  assert.match(secDocs.markdown, /chats\.board-access/)
  const secIndex = await f.call(secToken, 'api', 'docs', 'index')
  assert.match(secIndex.markdown, /core\/chats/)

  const secApiList = await f.call(secToken, 'api', 'list', '--prefix', 'chats.')
  const secCmdNames = new Set(secApiList.map((c) => c.name))
  for (const required of [
    'chats.remote-open-batch',
    'chats.delete',
    'chats.board-list',
    'chats.board-get',
    'chats.board-save',
    'chats.board-delete',
    'chats.board-member-add',
    'chats.board-member-remove',
    'chats.board-access',
    'chats.board-send',
    'chats.board-stop',
    'chats.board-history',
    'chats.board-turn',
    'chats.board-turn-save',
    'chats.board-clear-history',
    'chats.board-synthesize',
    'chats.board-request',
    'chats.board-request-status',
    'chats.board-request-cancel',
  ]) {
    assert.ok(secCmdNames.has(required), `Secretary api.list missing ${required}`)
  }

  // Ordinary employees must NOT see admin-only Board commands in their api.list,
  // while seeing their delegated board-* read/request commands.
  const empApiList = await f.call(boardSenderToken, 'api', 'list', '--prefix', 'chats.board-')
  const empBoardCmds = new Set(empApiList.map((c) => c.name))
  for (const allowed of [
    'chats.board-list',
    'chats.board-get',
    'chats.board-history',
    'chats.board-turn',
    'chats.board-request',
    'chats.board-request-status',
    'chats.board-request-cancel',
  ]) {
    assert.ok(empBoardCmds.has(allowed), `Employee api.list missing ${allowed}`)
  }
  for (const forbidden of [
    'chats.board-save',
    'chats.board-delete',
    'chats.board-member-add',
    'chats.board-member-remove',
    'chats.board-access',
    'chats.board-send',
    'chats.board-stop',
    'chats.board-turn-save',
    'chats.board-clear-history',
    'chats.board-synthesize',
  ]) {
    assert.equal(empBoardCmds.has(forbidden), false, `Employee api.list must hide ${forbidden}`)
  }

  // 2. Secretary creates 3 Web AI sessions and manages a Multi-AI Board entirely via CLI!
  const charA = await cli(secToken, 'create', '--name', 'Alpha AI', '--provider-id', 'fixture')
  const charB = await cli(secToken, 'create', '--name', 'Beta AI', '--provider-id', 'fixture')
  const charC = await cli(secToken, 'create', '--name', 'Gamma AI', '--provider-id', 'fixture')

  // Seed 1:1 messages on charA so we can verify Board-only employees NEVER read 1:1 history
  await cli(secToken, 'send', '--characters', JSON.stringify([charA.id]), '--prompt', 'Secret 1:1 Alpha prompt')

  // Secretary creates Board B containing Alpha + Beta
  const board = await cli(
    secToken,
    'board-save',
    '--name',
    'Architecture Council',
    '--description',
    'Multi-model consensus review',
    '--targets',
    JSON.stringify([`web:${charA.id}`, `web:${charB.id}`]),
    '--columns',
    '2',
    '--system-prefix',
    'Be concise.',
  )
  assert.equal(board.name, 'Architecture Council')
  assert.equal(board.revision, 1)
  assert.deepEqual(board.targetKeys, [`web:${charA.id}`, `web:${charB.id}`])

  // Secretary adds Gamma, then removes Gamma -> Gamma 1:1 session must still exist!
  const withGamma = await cli(secToken, 'board-member-add', board.id, '--targets', JSON.stringify([`web:${charC.id}`]))
  assert.deepEqual(withGamma.targetKeys, [`web:${charA.id}`, `web:${charB.id}`, `web:${charC.id}`])
  const withoutGamma = await cli(secToken, 'board-member-remove', board.id, '--targets', JSON.stringify([`web:${charC.id}`]))
  assert.deepEqual(withoutGamma.targetKeys, [`web:${charA.id}`, `web:${charB.id}`])
  assert.equal((await cli(secToken, 'get', charC.id)).id, charC.id)

  // Secretary broadcasts a prompt to Board B via CLI (`chats.board-send`) and synthesizes!
  const secSend = await cli(secToken, 'board-send', board.id, '--prompt', 'Compare Raft vs Paxos')
  assert.equal(secSend.boardId, board.id)
  assert.equal(secSend.turn.results[`web:${charA.id}`].status, 'done')
  assert.equal(secSend.turn.results[`web:${charB.id}`].status, 'done')
  assert.match(secSend.turn.results[`web:${charA.id}`].text, /Raft vs Paxos/)

  const synth = await cli(secToken, 'board-synthesize', board.id, '--turn-id', secSend.turnId, '--synthesizer-id', charC.id, '--mode', 'compare')
  assert.equal(synth.ok, true)
  assert.equal(synth.synthesizerId, charC.id)

  // =========================================================================
  // INVARIANT 1: Employee with 1:1 `send` grants on ALL Board members (charA & charB)
  //              MUST STILL HAVE ZERO ACCESS TO BOARD B!
  // =========================================================================
  const accA = await cli(secToken, 'access', charA.id)
  const accB = await cli(secToken, 'access', charB.id)
  await cli(secToken, 'access', charA.id, '--grants', JSON.stringify([{ employeeId: empChatOnly.id, level: 'send' }]), '--expected-revision', String(accA.revision))
  await cli(secToken, 'access', charB.id, '--grants', JSON.stringify([{ employeeId: empChatOnly.id, level: 'send' }]), '--expected-revision', String(accB.revision))

  // Verify empChatOnly CAN list & read & send to charA and charB directly
  const chatOnlyList = await cli(chatOnlyToken, 'list')
  assert.deepEqual(chatOnlyList.characters.map((c) => c.id).sort(), [charA.id, charB.id].sort())
  const directReqA = await cli(chatOnlyToken, 'request', charA.id, '--prompt', 'Direct 1:1 question', '--client-request-id', 'chat-only-1')
  assert.ok(directReqA.roundId)

  // Verify empChatOnly CANNOT discover, read, or use Board B!
  assert.deepEqual(await cli(chatOnlyToken, 'board-list'), { boards: [] })
  await denyChats(chatOnlyToken, 'board-get', { id: board.id }, /Board read authorization required/)
  await denyChats(chatOnlyToken, 'board-history', { id: board.id }, /Board read authorization required/)
  await denyChats(chatOnlyToken, 'board-turn', { id: board.id, turnId: secSend.turnId }, /Board read authorization required/)
  await denyChats(chatOnlyToken, 'board-request', { id: board.id, prompt: 'Try board', clientRequestId: 'deny-1' }, /Board send authorization required/)
  await denyChats(chatOnlyToken, 'board-send', { id: board.id, prompt: 'Admin send' }, /Secretary/i)
  await denyChats(chatOnlyToken, 'board-access', { id: board.id }, /Secretary/i)
  await denyChats(chatOnlyToken, 'board-save', { name: 'Rogue Board' }, /Secretary/i)
  await denyChats(chatOnlyToken, 'board-turn-save', { id: board.id, turnId: secSend.turnId, winnerKey: `web:${charA.id}` }, /Secretary/i)
  await denyChats(chatOnlyToken, 'board-delete', { id: board.id }, /Secretary/i)

  // =========================================================================
  // INVARIANT 2: Employee with explicit Board B grant (`chats.board-access`)
  //              CAN operate Board B, yet MUST HAVE ZERO ACCESS to:
  //              - ANY individual 1:1 Web AI session (NOT EVEN charA or charB!)
  //              - ANY private employee (`empPrivatePeer`)!
  // =========================================================================
  const boardAcl0 = await cli(secToken, 'board-access', board.id)
  assert.equal(boardAcl0.revision, 0)
  assert.deepEqual(boardAcl0.grants, [])
  const boardGrants = [
    { employeeId: empBoardReader.id, level: 'read' },
    { employeeId: empBoardSender.id, level: 'send' },
  ]
  const boardAcl1 = await cli(secToken, 'board-access', board.id, '--grants', JSON.stringify(boardGrants), '--expected-revision', '0')
  assert.equal(boardAcl1.revision, 1)
  // Stale revision rejected
  await denyChats(secToken, 'board-access', { id: board.id, grants: [], expectedRevision: 0 }, /changed|revision/i)

  // BoardReader: CAN read Board B (sanitized), CANNOT send to Board B
  const readerBoards = await cli(boardReaderToken, 'board-list')
  assert.equal(readerBoards.boards.length, 1)
  assert.equal(readerBoards.boards[0].id, board.id)
  assert.equal(readerBoards.boards[0].accessLevel, 'read')
  assert.equal(readerBoards.boards[0].access, undefined)

  const readerDetail = await cli(boardReaderToken, 'board-get', board.id)
  assert.equal(readerDetail.id, board.id)
  assert.equal(readerDetail.access, undefined)
  const readerHist = await cli(boardReaderToken, 'board-history', board.id, '--limit', '10')
  assert.equal(readerHist.turns.length, 1)
  assert.equal(readerHist.turns[0].results[`web:${charA.id}`].runId, undefined)
  assert.equal(readerHist.turns[0].results[`web:${charA.id}`].roundId, undefined)
  await denyChats(boardReaderToken, 'board-request', { id: board.id, prompt: 'Read-only attempt', clientRequestId: 'ro-1' }, /Board send authorization required/)
  await denyChats(boardReaderToken, 'board-turn-save', { id: board.id, turnId: secSend.turnId, winnerKey: `web:${charA.id}` }, /Secretary/i)
  await denyChats(boardSenderToken, 'board-turn-save', { id: board.id, turnId: secSend.turnId, winnerKey: `web:${charA.id}` }, /Secretary/i)

  // Verify `chats.board-turn-save` CLI roundtrip persistence, winner/quotedRef clear, edge validation & employee projection!
  const savedTurnId = 'turn-save-roundtrip-01'
  const quotedRef = {
    sourceKey: `web:${charA.id}`,
    sourceName: 'Alpha AI',
    sourceVendor: 'fixture',
    turnId: secSend.turnId,
    turnNum: 1,
    excerpt: 'Raft favors leader clarity.',
    fullText: 'Raft favors leader clarity over Multi-Paxos generality.',
    intent: 'verify',
  }
  const savedResults = {
    [`web:${charA.id}`]: { status: 'done', text: 'Alpha verified Raft clarity.', runId: 'secret-run-a', roundId: 'secret-round-a', latencyMs: 120, updatedAt: Date.now() },
    [`web:${charB.id}`]: { status: 'done', text: 'Beta added Pre-Vote recommendation.', runId: 'secret-run-b', roundId: 'secret-round-b', latencyMs: 180, updatedAt: Date.now() },
  }
  const upsertedTurn = await cli(
    secToken,
    'board-turn-save',
    board.id,
    '--turn-id',
    savedTurnId,
    '--prompt',
    'Verify Raft vs Paxos tradeoffs',
    '--wire-prompt',
    'FULL_WIRE_PROMPT_WITH_QUOTED_CONTEXT',
    '--turn-kind',
    'critique',
    '--quoted-ref',
    JSON.stringify(quotedRef),
    '--winner-key',
    `web:${charA.id}`,
    '--target-keys',
    JSON.stringify([`web:${charA.id}`, `web:${charB.id}`]),
    '--results',
    JSON.stringify(savedResults),
  )
  assert.equal(upsertedTurn.id, savedTurnId)
  assert.equal(upsertedTurn.turnKind, 'critique')
  assert.equal(upsertedTurn.winnerKey, `web:${charA.id}`)
  assert.equal(upsertedTurn.wirePrompt, 'FULL_WIRE_PROMPT_WITH_QUOTED_CONTEXT')
  assert.equal(upsertedTurn.quotedRef?.sourceKey, `web:${charA.id}`)
  assert.equal(upsertedTurn.quotedRef?.intent, 'verify')

  const secTurnRead = await cli(secToken, 'board-turn', board.id, '--turn-id', savedTurnId)
  assert.equal(secTurnRead.winnerKey, `web:${charA.id}`)
  assert.equal(secTurnRead.wirePrompt, 'FULL_WIRE_PROMPT_WITH_QUOTED_CONTEXT')
  assert.equal(secTurnRead.quotedRef?.excerpt, 'Raft favors leader clarity.')

  // Employee with Board read grant sees sanitized projection (winnerKey + turnKind visible; wirePrompt/runId/roundId stripped!)
  const readerTurnRead = await cli(boardReaderToken, 'board-turn', board.id, '--turn-id', savedTurnId)
  assert.equal(readerTurnRead.turnKind, 'critique')
  assert.equal(readerTurnRead.winnerKey, `web:${charA.id}`)
  assert.equal(readerTurnRead.wirePrompt, undefined)
  assert.equal(readerTurnRead.results[`web:${charA.id}`].runId, undefined)
  assert.equal(readerTurnRead.results[`web:${charA.id}`].roundId, undefined)

  // Switch winnerKey -> charB, then clear winnerKey & quotedRef with null, and verify persistence across Core restart!
  const switchedWinner = await cli(secToken, 'board-turn-save', board.id, '--turn-id', savedTurnId, '--winner-key', `web:${charB.id}`)
  assert.equal(switchedWinner.winnerKey, `web:${charB.id}`)
  assert.equal(switchedWinner.wirePrompt, 'FULL_WIRE_PROMPT_WITH_QUOTED_CONTEXT')
  const clearedWinner = await cli(secToken, 'board-turn-save', board.id, '--turn-id', savedTurnId, '--winner-key', 'null', '--quoted-ref', 'null')
  assert.equal(clearedWinner.winnerKey, undefined)
  assert.equal(clearedWinner.quotedRef, undefined)
  assert.equal(clearedWinner.results[`web:${charA.id}`].text, 'Alpha verified Raft clarity.')

  // Validation boundaries: whitespace turnId & nonexistent boardId must reject
  await denyChats(secToken, 'board-turn-save', { id: board.id, turnId: '   ' }, /Invalid Board turn id/)
  await denyChats(secToken, 'board-turn-save', { id: 'nonexistent-board-id', turnId: savedTurnId }, /Unknown Multi-AI Board/i)

  // Metadata preservation + skills sanitization on partial upsert:
  const richTs = Date.now() + 5000
  const richSaved = await cli(
    secToken,
    'board-turn-save',
    board.id,
    '--turn-id',
    savedTurnId,
    '--skills',
    JSON.stringify([
      { id: 'sk-arch', slug: 'arch-review', name: 'Architecture Review', icon: 'layers', accent: 'indigo', description: 'Check consensus' },
      { bogus: true, id: 123 },
    ]),
    '--results',
    JSON.stringify({
      [`web:${charA.id}`]: {
        status: 'done',
        text: 'Alpha rich reply',
        thinkingText: 'Deep consensus reasoning',
        citations: [{ title: 'Raft paper', url: 'https://raft.github.io/' }],
        runId: 'rich-run-a',
        roundId: 'rich-round-a',
        latencyMs: 321,
        updatedAt: richTs,
      },
    }),
  )
  assert.equal(richSaved.skills?.length, 1, 'Malformed skills entries must be sanitized out')
  assert.equal(richSaved.skills?.[0]?.slug, 'arch-review')
  // Partial update with same timestamp omitting optional metadata MUST preserve thinkingText/citations/runId/roundId/latencyMs!
  const partialSaved = await cli(
    secToken,
    'board-turn-save',
    board.id,
    '--turn-id',
    savedTurnId,
    '--results',
    JSON.stringify({
      [`web:${charA.id}`]: {
        status: 'done',
        text: 'Alpha rich reply',
        updatedAt: richTs,
      },
    }),
  )
  assert.equal(partialSaved.results[`web:${charA.id}`].thinkingText, 'Deep consensus reasoning')
  assert.equal(partialSaved.results[`web:${charA.id}`].citations?.[0]?.title, 'Raft paper')
  assert.equal(partialSaved.results[`web:${charA.id}`].runId, 'rich-run-a')
  assert.equal(partialSaved.results[`web:${charA.id}`].roundId, 'rich-round-a')
  assert.equal(partialSaved.results[`web:${charA.id}`].latencyMs, 321)

  // Restart Core and verify upserted turn survived on disk!
  await f.stop()
  await f.start()
  const persistedTurn = await cli(secToken, 'board-turn', board.id, '--turn-id', savedTurnId)
  assert.equal(persistedTurn.id, savedTurnId)
  assert.equal(persistedTurn.prompt, 'Verify Raft vs Paxos tradeoffs')
  assert.equal(persistedTurn.wirePrompt, 'FULL_WIRE_PROMPT_WITH_QUOTED_CONTEXT')
  assert.equal(persistedTurn.turnKind, 'critique')
  assert.equal(persistedTurn.winnerKey, undefined)
  assert.equal(persistedTurn.quotedRef, undefined)
  assert.equal(persistedTurn.skills?.[0]?.slug, 'arch-review')
  assert.equal(persistedTurn.results[`web:${charA.id}`].thinkingText, 'Deep consensus reasoning')
  assert.equal(persistedTurn.results[`web:${charB.id}`].text, 'Beta added Pre-Vote recommendation.')

  // Tombstone anti-resurrection: deleting a single turn (or pre-arrival delete) blocks stale board-turn-save!
  await cli(secToken, 'board-clear-history', board.id, '--turn-id', savedTurnId)
  await denyChats(
    secToken,
    'board-turn-save',
    { id: board.id, turnId: savedTurnId, prompt: 'Zombie resurrection attempt' },
    /deleted/i,
  )
  await cli(secToken, 'board-clear-history', board.id, '--turn-id', 'pre-arrival-deleted-turn')
  await denyChats(
    secToken,
    'board-turn-save',
    { id: board.id, turnId: 'pre-arrival-deleted-turn', prompt: 'Delayed save after delete' },
    /deleted/i,
  )
  const adminHistWithTombstones = await cli(secToken, 'board-history', board.id, '--limit', '10')
  assert.ok(adminHistWithTombstones.deletedTurnIds?.includes(savedTurnId), 'Admin board-history exposes deletedTurnIds for client reconciliation')
  assert.ok(adminHistWithTombstones.deletedTurnIds?.includes('pre-arrival-deleted-turn'))
  const readerHistAfterDelete = await cli(boardReaderToken, 'board-history', board.id, '--limit', '10')
  assert.equal(readerHistAfterDelete.deletedTurnIds, undefined, 'Employee board-history must not expose internal tombstone metadata')
  assert.equal(readerHistAfterDelete.clearedAt, undefined)

  // Full board clear tombstone: stale saves with createdAt <= clearedAt reject, while brand-new turns after clear succeed!
  const staleCreatedAt = Date.now() - 1000
  await cli(secToken, 'board-clear-history', board.id)
  await denyChats(
    secToken,
    'board-turn-save',
    { id: board.id, turnId: 'stale-before-clear', prompt: 'Old turn', createdAt: staleCreatedAt },
    /deleted/i,
  )
  const freshAfterClear = await cli(
    secToken,
    'board-turn-save',
    board.id,
    '--turn-id',
    'fresh-after-clear',
    '--prompt',
    'New turn after clear',
    '--created-at',
    String(Date.now() + 5000),
  )
  assert.equal(freshAfterClear.id, 'fresh-after-clear')
  await cli(secToken, 'board-clear-history', board.id, '--turn-id', 'fresh-after-clear')

  // BoardSender: CAN send to Board B via `chats.board-request` and read results!
  const [req1, req1Retry] = await Promise.all([
    cli(boardSenderToken, 'board-request', board.id, '--prompt', 'Evaluate B-tree vs LSM [[slow]]', '--client-request-id', 'brd-emp-01'),
    cli(boardSenderToken, 'board-request', board.id, '--prompt', 'Evaluate B-tree vs LSM [[slow]]', '--client-request-id', 'brd-emp-01'),
  ])
  assert.equal(req1Retry.turnId, req1.turnId)
  await denyChats(boardSenderToken, 'board-request', { id: board.id, prompt: 'Changed prompt', clientRequestId: 'brd-emp-01' }, /different prompt/)
  // Another employee cannot read BoardSender's request receipt!
  await denyChats(boardReaderToken, 'board-request-status', { id: board.id, clientRequestId: 'brd-emp-01' }, /current caller/)

  const settled = await cli(boardSenderToken, 'board-request-status', board.id, '--client-request-id', 'brd-emp-01', '--wait-seconds', '10')
  assert.equal(settled.status, 'done')
  assert.equal(settled.results[`web:${charA.id}`].status, 'done')
  assert.equal(settled.results[`web:${charB.id}`].status, 'done')
  assert.match(settled.results[`web:${charA.id}`].text, /B-tree vs LSM/)

  // STRICT ISOLATION CHECK: BoardSender STILL CANNOT access charA, charB, charC, OR empPrivatePeer!
  assert.deepEqual(await cli(boardSenderToken, 'list'), { characters: [], bots: [] })
  await denyChats(boardSenderToken, 'get', { id: charA.id }, /Chat read authorization required/)
  await denyChats(boardSenderToken, 'history', { id: charA.id }, /Chat read authorization required/)
  await denyChats(boardSenderToken, 'request', { id: charA.id, prompt: 'Sneak into charA', clientRequestId: 'sneak-a' }, /Chat send authorization required/)
  await denyChats(boardSenderToken, 'get', { id: charB.id }, /Chat read authorization required/)
  await denyChats(boardSenderToken, 'history', { id: charB.id }, /Chat read authorization required/)
  await denyChats(boardSenderToken, 'request', { id: charB.id, prompt: 'Sneak into charB', clientRequestId: 'sneak-b' }, /Chat send authorization required/)

  // Private employee isolation check: BoardSender cannot read or send to empPrivatePeer
  await denyCmd(boardSenderToken, 'direct.history', { employee: empPrivatePeer.id })
  await denyCmd(boardSenderToken, 'direct.send', { employee: empPrivatePeer.id, text: 'Unauthorized DM' })
  await denyCmd(boardSenderToken, 'session.transcript', { employee: empPrivatePeer.id })
  await denyCmd(boardSenderToken, 'session.send', { employee: empPrivatePeer.id, text: 'Unauthorized task' })

  // =========================================================================
  // INVARIANT 3: Revoking Board access blocks Board immediately without affecting 1:1 grants;
  //              Secretary batch delete prunes Board targetKeys cleanly & board-delete preserves 1:1 sessions.
  // =========================================================================
  await cli(secToken, 'board-access', board.id, '--grants', '[]', '--expected-revision', String(boardAcl1.revision))
  assert.deepEqual(await cli(boardSenderToken, 'board-list'), { boards: [] })
  await denyChats(boardSenderToken, 'board-get', { id: board.id }, /Board read authorization required/)
  await denyChats(boardSenderToken, 'board-request', { id: board.id, prompt: 'After revoke', clientRequestId: 'after-revoke' }, /Board send authorization required/)
  // empChatOnly's 1:1 session access is completely unaffected!
  assert.equal((await cli(chatOnlyToken, 'get', charA.id)).id, charA.id)

  // Test Secretary batch delete (`chats.delete --ids [...]`) + Board target pruning
  const temp1 = await cli(secToken, 'create', '--name', 'Temp One', '--provider-id', 'fixture')
  const temp2 = await cli(secToken, 'create', '--name', 'Temp Two', '--provider-id', 'fixture')
  await cli(secToken, 'board-member-add', board.id, '--targets', JSON.stringify([`web:${temp1.id}`]))
  const batchDel = await cli(secToken, 'delete', '--ids', JSON.stringify([temp1.id, temp2.id]))
  assert.equal(batchDel.ok, true)
  assert.deepEqual(batchDel.deletedIds.sort(), [temp1.id, temp2.id].sort())
  assert.deepEqual(batchDel.failed, [])
  // temp1 was automatically pruned from board.targetKeys
  const boardAfterPrune = await cli(secToken, 'board-get', board.id)
  assert.equal(boardAfterPrune.targetKeys.includes(`web:${temp1.id}`), false)

  // Test Secretary `chats.board-delete` preserves charA and charB!
  const delBoard = await cli(secToken, 'board-delete', board.id)
  assert.equal(delBoard.deleted, true)
  assert.equal((await cli(secToken, 'get', charA.id)).id, charA.id)
  assert.equal((await cli(secToken, 'get', charB.id)).id, charB.id)

  // Test `chats.remote-open-batch` validation & fault isolation (Secretary allowed, Employee denied)
  await denyChats(boardSenderToken, 'remote-open-batch', { urls: ['https://chatgpt.com/c/nope'] }, /Secretary/i)
  const batchImportRes = await cli(secToken, 'remote-open-batch', '--urls', JSON.stringify(['https://unknown.example.com/nope']))
  assert.equal(batchImportRes.ok, true)
  assert.equal(batchImportRes.failed.length, 1)
  assert.match(batchImportRes.failed[0].error, /providerId/i)

  console.log('PASS chats-board-isolation-core-test.mjs (Secretary CLI parity, docs, batch ops, and strict 1:1 vs Board vs Private Employee isolation verified)')
} finally {
  await f.close()
}
