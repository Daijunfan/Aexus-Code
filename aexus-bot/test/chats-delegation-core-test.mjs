import assert from 'node:assert/strict'
import { fixtureCore } from './fixtures/headless-core.mjs'

const f = await fixtureCore({ AEXUS_BOT_CHATS_FIXTURE: '1', AEXUS_BOT_CHATS_DISABLE_EXT: '1' })
const admin = (...args) => f.cli('chats', ...args)
const cli = (token, ...args) => f.call(token, 'chats', ...args)
const deny = async (token, cmd, args, message) => {
  const reply = await f.request(token, 'chats.' + cmd, args)
  assert.equal(reply.ok, false, cmd)
  assert.match(reply.error, message, cmd)
}
const createChat = name => admin('create', '--name', name, '--provider-id', 'fixture')
const grant = (id, grants, revision) => admin('access', id, '--grants', JSON.stringify(grants), '--expected-revision', String(revision))

try {
  const reader = await f.create('Reader', 'manager')
  const sender = await f.create('Sender')
  const secondSender = await f.create('Second sender')
  const [readToken, sendToken, secondToken] = await Promise.all([reader, sender, secondSender].map(card => f.token(card.id)))
  const chat = await createChat('Project conversation')
  const hidden = await createChat('Private conversation')
  const attachment = await admin('attachment-upload', '--name', 'project.txt', '--data-base64', Buffer.from('abcdef').toString('base64'))
  await admin('send', '--characters', JSON.stringify([chat.id]), '--prompt', 'project report first', '--attachments', JSON.stringify([attachment.storedName]))
  await admin('send', '--characters', JSON.stringify([chat.id]), '--prompt', 'project report second')
  const hiddenSend = await admin('send', '--characters', JSON.stringify([hidden.id]), '--prompt', 'private')
  const hiddenRound = hiddenSend.results[0].roundId

  assert.deepEqual(await cli(readToken, 'list'), { characters: [], bots: [] })
  await deny(readToken, 'get', { id: chat.id }, /authorization required/)
  await deny(readToken, 'get', { id: 'unknown' }, /authorization required/)
  await deny(readToken, 'access', { id: chat.id }, /Secretary/i)
  await deny(readToken, 'follow', { characterId: chat.id }, /Secretary/i)
  await deny(sendToken, 'attachment-to-bot', {attachmentId:attachment.id,groupId:'cg_unlinked'}, /Secretary|administrator|only the user/i)
  const acl = [{ employeeId: reader.id, level: 'read' }, { employeeId: sender.id, level: 'send' }, { employeeId: secondSender.id, level: 'send' }]
  const current = await admin('access', chat.id)
  assert.equal(current.revision, 0)
  await grant(chat.id, acl, current.revision)
  await deny(null, 'access', { id: chat.id, grants: [], expectedRevision: 0 }, /changed|revision/i)
  assert.deepEqual((await cli(readToken, 'list')).characters.map(({ id, accessLevel }) => [id, accessLevel]), [[chat.id, 'read']])
  const details = await cli(readToken, 'get', chat.id)
  assert.equal(details.roundCount, 2)
  assert.equal(details.sessionUrl, undefined)
  assert.equal(details.access, undefined)
  assert.equal(details.rounds, undefined)

  const latest = await cli(readToken, 'history', chat.id, '--limit', '1')
  assert.deepEqual(latest.rounds.map(round => round.prompt), ['project report second'])
  assert.equal(latest.sessionUrl, undefined)
  const earlier = await cli(readToken, 'history', chat.id, '--limit', '1', '--before-round-id', latest.nextBeforeRoundId)
  assert.equal(earlier.nextBeforeRoundId, null)
  const [first] = earlier.rounds
  assert.equal(first.prompt, 'project report first')
  assert.equal(first.attachments[0].path, undefined)
  assert.equal(first.attachments[0].storedName, undefined)
  assert.deepEqual(await cli(readToken, 'round', chat.id, '--round-id', first.id), first)
  const results = await cli(readToken, 'search', chat.id, '--query', 'PROJECT REPORT', '--limit', '1')
  assert.equal(results.matches[0].roundId, details.latestRoundId)
  assert.equal((await cli(readToken, 'search', chat.id, '--query', 'project report', '--before-round-id', results.nextBeforeRoundId)).matches[0].roundId, first.id)
  const readAttachment = (...args) => cli(readToken, 'attachment-read', chat.id, '--round-id', first.id, '--attachment-id', attachment.id, ...args)
  const chunk = await readAttachment('--limit', '3')
  assert.equal(Buffer.from(chunk.dataBase64, 'base64').toString(), 'abc')
  const end = await readAttachment('--offset', String(chunk.nextOffset))
  assert.equal(Buffer.from(end.dataBase64, 'base64').toString(), 'def')
  assert.equal(end.nextOffset, null)
  await deny(readToken, 'attachment-read', { id: hidden.id, roundId: first.id, attachmentId: attachment.id }, /authorization required/)
  await deny(readToken, 'round', { id: chat.id, roundId: hiddenRound }, /not found/i)

  const request = { id: chat.id, prompt: 'project report [[slow]]', clientRequestId: 'report-0815' }
  await deny(readToken, 'request', request, /send authorization required/)
  const [accepted, retried] = await Promise.all([
    cli(sendToken, 'request', chat.id, '--prompt', request.prompt, '--client-request-id', request.clientRequestId),
    cli(sendToken, 'request', chat.id, '--prompt', request.prompt, '--client-request-id', request.clientRequestId),
  ])
  assert.equal(retried.roundId, accepted.roundId)
  await deny(sendToken, 'request', { ...request, prompt: 'changed prompt' }, /different prompt/)
  const key = { id: chat.id, clientRequestId: request.clientRequestId }
  await deny(secondToken, 'request-status', key, /current caller/)
  await deny(secondToken, 'request-cancel', key, /current caller/)
  const complete = await cli(sendToken, 'request-status', chat.id, '--client-request-id', request.clientRequestId, '--wait-seconds', '5')
  assert.equal(complete.status, 'done')
  assert.match(complete.reply, /project report/)
  const transcript = await cli(readToken, 'history', chat.id)
  assert.equal(transcript.rounds.filter(round => round.prompt === request.prompt).length, 1)
  assert.equal(transcript.rounds.at(-1).request, undefined)

  const submit = async (token, clientRequestId, prompt) => {
    const reply = await f.request(token, 'chats.request', { id: chat.id, clientRequestId, prompt })
    assert.ok(reply.ok, reply.error)
    return reply.data
  }
  await submit(sendToken, 'first-in-line', 'first in line [[slow]]')
  await submit(secondToken, 'cancel-queued', 'second in line [[slow]]')
  const cancel = await f.request(secondToken, 'chats.request-cancel', { id: chat.id, clientRequestId: 'cancel-queued' })
  assert.ok(cancel.ok && cancel.data.cancellationRequested, cancel.error)
  assert.equal((await cli(secondToken, 'request-status', chat.id, '--client-request-id', 'cancel-queued', '--wait-seconds', '5')).status, 'interrupted')
  assert.equal((await cli(sendToken, 'request-status', chat.id, '--client-request-id', 'first-in-line', '--wait-seconds', '5')).status, 'done')

  await submit(sendToken, 'prior-authorized', 'already running [[slow]]')
  await submit(secondToken, 'queued-before-revoke', 'queued before revoke')
  const replaceAccess = async (grants, expectedRevision) => {
    const reply = await f.request(null, 'chats.access', { id: chat.id, grants, expectedRevision })
    assert.ok(reply.ok, reply.error)
    return reply.data.revision
  }
  const revision = await replaceAccess(acl.filter(grant => grant.employeeId !== secondSender.id), current.revision + 1)
  await deny(secondToken, 'history', { id: chat.id }, /authorization required/)
  await replaceAccess(acl, revision)
  const revoked = await cli(secondToken, 'request-status', chat.id, '--client-request-id', 'queued-before-revoke', '--wait-seconds', '5')
  assert.equal(revoked.status, 'error')
  assert.equal(revoked.reply, '')

  const spec = {
    name: 'Recurring Chats brief', enabled: true,
    action: { type: 'agent', employeeId: reader.id, engine: 'codex', prompt: `Read the brief using agents chats history ${chat.id} --limit 10 --json` },
    rule: { kind: 'weekly', time: '08:00', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Shanghai' },
  }
  const schedule = await f.call(readToken, 'schedule', 'create', '--spec', JSON.stringify(spec))
  assert.equal(schedule.action.employeeId, reader.id)
  assert.ok(schedule.nextAt)
  const run = await f.call(readToken, 'schedule', 'run', schedule.id)
  await f.until(async () => {
    const recent = await f.call(readToken, 'schedule', 'history', schedule.id, '--limit', '1')
    if (recent[0]?.id !== run.id || recent[0].status === 'running') return false
    assert.equal(recent[0].status, 'succeeded', JSON.stringify(recent[0]))
    return true
  }, 'scheduled employee turn completed')
  assert.equal((await f.call(readToken, 'schedule', 'get', schedule.id)).nextAt, schedule.nextAt)
  await f.call(readToken, 'schedule', 'pause', schedule.id)

  await f.stop()
  await f.start()
  assert.equal((await submit(sendToken, request.clientRequestId, request.prompt)).roundId, accepted.roundId)
  const fork = await admin('fork', chat.id, '--name', 'Separate scope')
  await deny(sendToken, 'get', { id: fork.id }, /authorization required/)
  await admin('new-chat', chat.id)
  await deny(readToken, 'history', { id: chat.id }, /authorization required/)
  const reset = await admin('access', chat.id)
  assert.deepEqual(reset.grants, [])
  await grant(chat.id, acl, reset.revision)
  await deny(sendToken, 'request', request, /history for this request was cleared/)
  assert.equal((await cli(readToken, 'history', chat.id)).rounds.length, 0)
  console.log('PASS Chats CLI permissions, transcript and files, request isolation/cancellation, persistent deduplication, and recurring schedule registration')
} finally {
  await f.close()
}
