// End-to-end Core + CLI + localTunnel verification for unified English folder naming,
// Employee/Group/Bot-Channel cross-host migration, rollback, authorization, and cross-host upload/scheduler.
// Uses isolated disposable AEXUS_BOT_HOME and simulated hosts; zero production state or paid model calls.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  allocateUniqueSlugSync,
  directoryName,
  normalizeFolderSlug,
  RESERVED_WORKSPACE_CONTAINERS,
} from '../src/shared/directory-names.ts'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { localTunnel } from './fixtures/local-tunnel.mjs'

const root = path.resolve(import.meta.dirname, '..')
const fixtureOS = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP+kAAAAASUVORK5CYII=',
  'base64',
)

const passed = []
const pass = (msg) => {
  passed.push(msg)
  console.log('PASS ' + msg)
}

// ---------------------------------------------------------------------------
// 1. Canonical English ASCII folder slugifier & collision-safe allocation
// ---------------------------------------------------------------------------
{
  const expected = [
    ['每日新闻简报', 'daily-news-briefing'],
    ['金融投研简报', 'finance-research-briefing'],
    ['16点观点文章', '16h-opinion-articles'],
    ['16点观点文章写作员', '16h-opinion-writer'],
    ['全能新闻总结员', 'all-in-one-news-summarizer'],
    ['科研专家', 'research-expert'],
    ['代码架构师', 'code-architect'],
    ['PPT大师', 'ppt-master'],
    ['秘书', 'secretary'],
    ['金融行业分析师', 'finance-analyst'],
    ['新闻简报群', 'news-briefing-group'],
    ['每日投研讨论组', 'daily-investment-research-discussion-group'],
    ['知乎专栏', 'zhihu-column'],
    ['首席秘书', 'chief-secretary'],
    ['AI论文精读', 'ai-paper-reading'],
    ['My Cool Group! (v2)', 'my-cool-group-v2'],
    ['CON', 'workspace-con'],
  ]
  for (const [input, want] of expected) {
    const got = normalizeFolderSlug(input)
    assert.equal(got, want, `normalizeFolderSlug(${JSON.stringify(input)})`)
    assert.match(got, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `ASCII-only slug: ${got}`)
    assert.equal(directoryName(input, 'workspace'), got)
  }
  const emojiSlug = normalizeFolderSlug('🚀✨')
  assert.match(emojiSlug, /^workspace-[a-z0-9]+$/)
  assert.notEqual(emojiSlug, normalizeFolderSlug('🎉🔥'))
  const taken = new Set(['daily-news-briefing', 'daily-news-briefing-2'])
  assert.equal(
    allocateUniqueSlugSync('daily-news-briefing', (c) => taken.has(c), 'cg_abc12345'),
    'daily-news-briefing-3',
  )
  assert.ok(RESERVED_WORKSPACE_CONTAINERS.includes('groups'))
  assert.ok(RESERVED_WORKSPACE_CONTAINERS.includes('bot-channels'))
  assert.ok(RESERVED_WORKSPACE_CONTAINERS.includes('channels'))
  pass('Canonical English ASCII slugifier, domain glossary, pinyin fallback, and collision-safe allocator')
}

// ---------------------------------------------------------------------------
// 2. CLI parse-only verification for all new migration & storage CLI routes
// ---------------------------------------------------------------------------
{
  const cases = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/cli-input-cases.json'), 'utf8'))
  const migrationCases = cases.filter(({expected,args}) =>
    /^(card|chat|channel)\.(migrate|migrate-status|storage-info)$/.test(expected.cmd) ||
    (['chat.create', 'channel.create'].includes(expected.cmd) && args.includes('--host')),
  )
  assert.equal(migrationCases.length, 10)
  for (const item of migrationCases) {
    const res = spawnSync(process.execPath, [path.join(root, 'bin/agents'), ...item.args, '--json'], {
      cwd: root,
      env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' },
      input: '{}',
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, `${item.args.join(' ')} failed: ${res.stderr}`)
    const actual = JSON.parse(res.stdout)
    assert.deepEqual(actual, item.expected, `CLI parse mismatch for: ${item.args.join(' ')}`)
  }
  pass('All 10 CLI parse-only contracts (card/chat/channel migrate, migrate-status, storage-info, --host/--local)')
}

// ---------------------------------------------------------------------------
// 3. Python streaming tar + SHA-256 manifest pack/unpack/scan verification
// ---------------------------------------------------------------------------
{
  const pyTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-mig-stream-')))
  try {
    const src = path.join(pyTemp, 'src')
    const dst = path.join(pyTemp, 'dst')
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(src, 'hello.txt'), 'Hello streaming tar!\n')
    fs.writeFileSync(path.join(src, 'sub', 'img.png'), png1x1)
    fs.symlinkSync('hello.txt', path.join(src, 'rel-link.txt'))
    const script = path.join(root, 'Modules/Tunnel/migration_stream.py')
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')

    // Add .aexus-bot/trash entry + escaping symlink to verify preserveTrash=true & symlink safety!
    fs.mkdirSync(path.join(src, '.aexus-bot', 'trash'), { recursive: true })
    fs.writeFileSync(path.join(src, '.aexus-bot', 'trash', 'item.json'), JSON.stringify({ path: 'old.txt' }))
    fs.symlinkSync('/etc/passwd', path.join(src, 'escape.txt'))
    const packCfg = b64({ directory: src, preserveTrash: true, strictLinks: false })
    const unpackCfg = b64({ stageDir: dst, preserveTrash: true, strictLinks: false })

    const pyCode = `
import subprocess, sys, json
p1 = subprocess.Popen([sys.executable, ${JSON.stringify(script)}, 'local-pack', ${JSON.stringify(packCfg)}], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
p2 = subprocess.Popen([sys.executable, ${JSON.stringify(script)}, 'local-unpack', ${JSON.stringify(unpackCfg)}], stdin=p1.stdout, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
p1.stdout.close()
_, err2 = p2.communicate()
err1 = p1.stderr.read().decode('utf-8')
p1.wait()
if p1.returncode != 0 or p2.returncode != 0:
    sys.stderr.write(f'p1={p1.returncode} {err1} | p2={p2.returncode} {err2.decode()}')
    sys.exit(1)
print(json.dumps({'pack': [json.loads(l) for l in err1.strip().splitlines() if l.strip()], 'unpack': [json.loads(l) for l in err2.decode().strip().splitlines() if l.strip()]}))
`
    const pipeRes = spawnSync('python3', ['-c', pyCode], { encoding: 'utf8' })
    assert.equal(pipeRes.status, 0, pipeRes.stderr)
    const piped = JSON.parse(pipeRes.stdout)
    const packManifest = piped.pack.find((e) => e.type === 'manifest')
    const unpackManifest = piped.unpack.find((e) => e.type === 'manifest')
    assert.equal(packManifest.files, 3)
    assert.equal(unpackManifest.files, 3)
    assert.equal(packManifest.digest, unpackManifest.digest)
    assert.equal(fs.readFileSync(path.join(dst, 'hello.txt'), 'utf8'), 'Hello streaming tar!\n')
    assert.ok(fs.readFileSync(path.join(dst, 'sub', 'img.png')).equals(png1x1))
    assert.equal(fs.readFileSync(path.join(dst, '.aexus-bot', 'trash', 'item.json'), 'utf8'), JSON.stringify({ path: 'old.txt' }))
    assert.equal(fs.readlinkSync(path.join(dst, 'rel-link.txt')), 'hello.txt')
    assert.ok(!fs.existsSync(path.join(dst, 'escape.txt')), 'escaping symlink must not be unpacked')

    // strictLinks=true (group mode) must reject symlinks outright.
    const strictRes = spawnSync('python3', [script, 'local-pack', b64({ directory: src, strictLinks: true })], { encoding: 'utf8' })
    assert.notEqual(strictRes.status, 0, 'strictLinks=true must reject symlinks')
  } finally {
    fs.rmSync(pyTemp, { recursive: true, force: true })
  }
  pass('Modules/Tunnel/migration_stream.py streaming tar + single-pass SHA-256 manifest + symlink safety')
}

// ---------------------------------------------------------------------------
// 4. Live Core end-to-end tests: naming, employee migration, group/bot-channel
//    migration, rollback, permissions, cross-host upload & local Mac scheduler
// ---------------------------------------------------------------------------
let f
try {
  f = await fixtureCore()
  await f.stop()
  f.env.AEXUS_BOT_TUNNEL_DIR = localTunnel(path.join(f.temp, 'tunnel'), root, 'offline-host')
  await f.start()

  const rpc = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const deny = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.equal(res.ok, false, `${cmd} should have been rejected`)
    return res.error
  }

  const fixtureRoot = fs.realpathSync.native(f.temp)
  const hostAPath = path.join(fixtureRoot, 'cloud-host-a')
  const hostBPath = path.join(fixtureRoot, 'cloud-host-b')
  const hostOfflinePath = path.join(fixtureRoot, 'cloud-host-offline')
  for (const dir of [hostAPath, hostBPath, hostOfflinePath]) fs.mkdirSync(dir, { recursive: true })

  const hostA = await rpc('host.create', {
    name: 'bupt208-sim',
    host: 'fixture-host-a',
    os: fixtureOS,
    defaultDirectory: hostAPath,
  })
  const hostB = await rpc('host.create', {
    name: 'cloud-b-sim',
    host: 'fixture-host-b',
    os: fixtureOS,
    defaultDirectory: hostBPath,
  })
  const hostOffline = await rpc('host.create', {
    name: 'offline-sim',
    host: 'offline-host',
    os: fixtureOS,
    defaultDirectory: hostOfflinePath,
  })

  // --- 4a. Default folder layout & reserved container protection ---
  const expert1 = await f.create('科研专家')
  const expert2 = await f.create('科研专家')
  assert.equal(path.basename(expert1.cwd), 'research-expert')
  assert.equal(path.basename(expert2.cwd), 'research-expert-2')
  await deny('card.create', { title: 'Bad container', folderName: 'groups', engine: 'codex' })
  await deny('card.create', { title: 'Bad container 2', folderName: 'bot-channels', engine: 'codex' })

  const group1 = await rpc('chat.create', { name: '新闻简报群', members: [expert1.id] })
  const botChan1 = await rpc('chat.create', { name: '每日新闻简报', kind: 'channel', members: [expert1.id] })
  // A dry run on a newly registered host must not depend on a previously created bucket.
  for (const [room,bucket] of [[group1,'groups'],[botChan1,'bot-channels']]) {
    const preview = await rpc('chat.migrate', {id:room.id,hostId:hostA.id,dryRun:true})
    assert.equal(path.dirname(preview.to.directory),path.join(hostAPath,bucket))
    assert.equal(fs.existsSync(path.join(hostAPath,bucket)),false)
  }
  const cloudChan = await rpc('chat.create', {
    name: '金融投研简报',
    kind: 'channel',
    members: [expert1.id],
    hostId: hostA.id,
  })
  assert.equal(path.basename(path.dirname(group1.storage.directory)), 'groups')
  assert.equal(path.basename(group1.storage.directory), 'news-briefing-group')
  assert.equal(path.basename(path.dirname(botChan1.storage.directory)), 'bot-channels')
  assert.equal(path.basename(botChan1.storage.directory), 'daily-news-briefing')
  assert.equal(cloudChan.storage.kind, 'remote')
  assert.equal(cloudChan.storage.hostId, hostA.id)
  assert.equal(path.basename(path.dirname(cloudChan.storage.directory)), 'bot-channels')
  assert.equal(path.basename(cloudChan.storage.directory), 'finance-research-briefing')

  const suggested = await rpc('workspace.suggest', { entityKind: 'bot-channel', title: '16点观点文章' })
  assert.ok(suggested.path.endsWith(path.join('bot-channels', '16h-opinion-articles')), suggested.path)
  const suggestedSelf = await rpc('workspace.suggest', { entityKind: 'employee', entityId: expert1.id, title: '科研专家' })
  assert.equal(path.basename(suggestedSelf.path), 'research-expert', 'self entityId must not append -2 suffix')
  const suggestedCloud = await rpc('workspace.suggest', {
    entityKind: 'group',
    title: 'AI论文精读',
    hostId: hostA.id,
  })
  assert.ok(suggestedCloud.path.endsWith('/groups/ai-paper-reading') || suggestedCloud.path.endsWith(path.join('groups', 'ai-paper-reading')), suggestedCloud.path)
  pass('Default local/cloud folder hierarchy (<workspacesRoot>/<bucket>/<slug>), collision suffixes, reserved container guard, and workspace.suggest')

  // --- 4b. Seed employee workspace, schedule, DM legacy attachment, and transcript ---
  const origLocalCwd = expert1.cwd
  fs.mkdirSync(path.join(origLocalCwd, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(origLocalCwd, 'MEMORY.md'), '# Research Memory\nImportant context.\n')
  fs.writeFileSync(path.join(origLocalCwd, 'notes', 'paper.txt'), 'Exact paper bytes 2026')
  fs.writeFileSync(path.join(origLocalCwd, 'notes', 'chart.png'), png1x1)
  const expectedPaperHash = sha256(Buffer.from('Exact paper bytes 2026'))
  const expectedPngHash = sha256(png1x1)

  // Create a local Mac schedule targeting expert1 + botChan1 (stays on Mac Core across migration!)
  const sched = await rpc('schedule.create', {
    spec: {
      name: '每日新闻简报定时任务',
      rule: { kind: 'interval', everySeconds: 3600 },
      action: { type: 'agent', employeeId: expert1.id, groupId: botChan1.id, prompt: '请整理今日科技新闻并发布到每日新闻简报。' },
    },
  })
  assert.equal(sched.enabled, true)

  // Seed direct-message ledger with a legacy workspace-bound attachment to verify materialization
  const dmDir = path.join(f.env.AEXUS_BOT_HOME, 'direct')
  fs.mkdirSync(dmDir, { recursive: true })
  const paperStat = fs.statSync(path.join(origLocalCwd, 'notes', 'paper.txt'))
  fs.writeFileSync(
    path.join(dmDir, `${expert1.id}.json`),
    JSON.stringify(
      {
        version: 1,
        revision: 1,
        readSequence: 1,
        entries: [
          {
            id: 'dm_legacy_1',
            sequence: 1,
            createdAt: Date.now() - 1000,
            role: 'agent',
            author: { kind: 'agent', employeeId: expert1.id },
            text: 'See legacy attachment',
            attachments: [
              {
                path: '@direct-file/notes/paper.txt',
                name: 'paper.txt',
                bytes: paperStat.size,
                kind: 'file',
              },
            ],
            sources: {
              '@direct-file/notes/paper.txt': {
                root: origLocalCwd,
                path: 'notes/paper.txt',
                bytes: paperStat.size,
                modifiedAt: paperStat.mtimeMs,
                binding: JSON.stringify({ mode: 'local', cwd: origLocalCwd }),
              },
            },
          },
        ],
      },
      null,
      2,
    ),
  )

  // Dry-run Local -> Cloud Host A
  // A local native-cloud binding used to pass dry-run and then fail on first use.
  for (const hostId of [null, '']) {
    const invalid = {id:expert1.id,hostId,kind:'cloud-native-worker'}
    assert.match(await deny('card.migrate',{...invalid,dryRun:true}), /Cloud Native Worker/)
    const preview=await rpc('card.clone-preview',invalid)
    assert.equal(preview.targetEngineReady,false)
    assert.match(preview.targetEngineError,/Cloud Native Worker/)
    assert.match(await deny('card.clone',{...invalid,title:'Impossible native target'}),/Cloud Native Worker/)
  }
  const empDry = await rpc('card.migrate', { id: expert1.id, hostId: hostA.id, dryRun: true })
  assert.equal(empDry.dryRun, true)
  assert.equal(empDry.from.kind, 'local')
  assert.equal(empDry.to.kind, 'remote')
  assert.equal(empDry.to.hostId, hostA.id)
  assert.ok(empDry.estimatedFiles >= 3)
  assert.ok(fs.existsSync(origLocalCwd), 'dryRun must not remove source')

  // Execute Local -> Cloud Host A migration (with clientRequestId idempotency)
  const mig1 = await rpc('card.migrate', {
    id: expert1.id,
    hostId: hostA.id,
    kind: 'worker',
    preserveContext: true,
    wait: true,
    clientRequestId: 'emp-mig-local-to-a',
  })
  assert.equal(mig1.job.status, 'completed', mig1.job.error)
  assert.equal(mig1.employee.id, expert1.id)
  assert.equal(mig1.employee.workspaceMode, 'cloud')
  assert.equal(mig1.employee.hostId, hostA.id)
  const cloudACwd = mig1.employee.cwd
  assert.ok(cloudACwd.startsWith(hostAPath + path.sep), `expected under hostAPath: ${cloudACwd}`)
  assert.equal(path.basename(cloudACwd), 'research-expert')
  assert.equal(sha256(fs.readFileSync(path.join(cloudACwd, 'notes', 'paper.txt'))), expectedPaperHash)
  assert.ok(fs.readFileSync(path.join(cloudACwd, 'notes', 'chart.png')).equals(png1x1))
  assert.ok(!fs.existsSync(origLocalCwd), 'old local source directory should be cleaned up post-commit')

  // Verify legacy DM attachment was materialized to Mac-local direct/media and binding cleared
  const dmAfter = JSON.parse(fs.readFileSync(path.join(dmDir, `${expert1.id}.json`), 'utf8'))
  const matSrc = dmAfter.entries[0].sources['@direct-file/notes/paper.txt']
  assert.equal(matSrc.binding, undefined, 'legacy DM attachment binding must be cleared after materialization')
  assert.ok(fs.existsSync(path.join(matSrc.root, matSrc.path)), 'materialized DM file must exist on Mac')

  // Verify schedule and group memberships survived intact
  const schedAfterA = await rpc('schedule.get', { id: sched.id })
  assert.equal(schedAfterA.enabled, true)
  assert.equal(schedAfterA.action.employeeId, expert1.id)
  assert.equal(schedAfterA.action.groupId, botChan1.id)
  assert.ok((await rpc('chat.get', { id: group1.id })).memberIds.includes(expert1.id))
  assert.ok((await rpc('chat.get', { id: botChan1.id })).memberIds.includes(expert1.id))

  // Idempotent retry with same clientRequestId returns same completed job
  const mig1Retry = await rpc('card.migrate', {
    id: expert1.id,
    hostId: hostA.id,
    kind: 'worker',
    preserveContext: true,
    wait: true,
    clientRequestId: 'emp-mig-local-to-a',
  })
  assert.equal(mig1Retry.job.jobId, mig1.job.jobId)
  assert.equal(mig1Retry.job.status, 'completed')

  // Verify transcript received migration notice
  const txAfterA = await rpc('session.transcript', { employee: expert1.id })
  assert.match(txAfterA.text, /Workspace migrated/i)
  pass('card.migrate Local -> Cloud Host A: SHA-256 verified, legacy DM materialized, schedule/memberships/ID preserved, source reclaimed, idempotent retry')

  // --- 4c. Cross-host upload: Cloud Host A employee -> Local Mac Bot Channel (nested subdir auto-create!) ---
  const expertToken = await f.token(expert1.id)
  const wsInfo = await rpc('conversation.workspace', { conversation: 'group:' + botChan1.id }, expertToken)
  assert.equal(wsInfo.nativeAccess, false, 'Cloud employee -> Local Mac Bot Channel must report nativeAccess=false')
  fs.writeFileSync(path.join(cloudACwd, 'briefing-today.md'), '# 每日新闻简报\n\nCloud-generated report!\n')
  const upJob = await rpc(
    'conversation.upload',
    {
      conversation: 'group:' + botChan1.id,
      from: { employee: 'self', path: 'briefing-today.md' },
      path: 'reports/2026-12-01/briefing-today.md',
      clientRequestId: 'cross-host-briefing-1',
    },
    expertToken,
  )
  await f.until(async () => {
    const st = await rpc('conversation.upload-status', { id: upJob.id }, expertToken)
    if (st.state === 'failed') throw Error('cross-host upload failed: ' + st.error)
    return st.state === 'completed'
  }, 'cross-host upload completion')
  const uploadedDiskPath = path.join(botChan1.storage.directory, 'reports', '2026-12-01', 'briefing-today.md')
  assert.equal(fs.readFileSync(uploadedDiskPath, 'utf8'), '# 每日新闻简报\n\nCloud-generated report!\n')
  const posted = await rpc(
    'chat.post',
    {
      id: botChan1.id,
      text: '今日简报已上传。',
      files: ['@workspace/reports/2026-12-01/briefing-today.md'],
      kind: 'result',
      clientMessageId: 'briefing-post-1',
    },
    expertToken,
  )
  assert.equal(posted.attachments[0].path, '@workspace/reports/2026-12-01/briefing-today.md')
  pass('Cross-host Cloud employee -> Local Mac Bot Channel conversation.upload (nested dir auto-create) + chat.post')

  // --- 4d. Employee Cloud Host A -> Cloud Host B (async wait:false + migrate-status) & Cloud B -> Local ---
  const mig2Start = await rpc('card.migrate', {
    id: expert1.id,
    hostId: hostB.id,
    kind: 'worker',
    wait: false,
  })
  assert.ok(mig2Start.job.jobId.startsWith('mig_'))
  const mig2Done = await f.until(async () => {
    const st = await rpc('card.migrate-status', { jobId: mig2Start.job.jobId })
    if (st.status === 'failed') throw Error('Cloud A -> B failed: ' + st.error)
    return st.status === 'completed' ? st : null
  }, 'Cloud A -> B migration')
  assert.equal(mig2Done.to.hostId, hostB.id)
  const cloudBCwd = mig2Done.to.directory
  assert.equal(sha256(fs.readFileSync(path.join(cloudBCwd, 'notes', 'paper.txt'))), expectedPaperHash)
  assert.ok(!fs.existsSync(cloudACwd), 'Host A source must be removed after Cloud A -> B')

  // Offline target rollback test
  await deny('card.migrate', { id: expert1.id, hostId: hostOffline.id, kind: 'worker', wait: true })
  assert.ok(fs.existsSync(path.join(cloudBCwd, 'notes', 'paper.txt')), 'Source must survive failed migration')
  assert.equal((await f.status(expert1.id)).hostId, hostB.id, 'sessions.json must remain unchanged on rollback')

  // Cloud B -> Local Mac
  const mig3 = await rpc('card.migrate', { id: expert1.id, hostId: null, wait: true })
  assert.equal(mig3.job.status, 'completed', mig3.job.error)
  assert.equal(mig3.employee.workspaceMode, 'local')
  assert.equal(mig3.employee.hostId, undefined)
  assert.equal(sha256(fs.readFileSync(path.join(mig3.employee.cwd, 'notes', 'chart.png'))), expectedPngHash)
  assert.ok(!fs.existsSync(cloudBCwd), 'Host B source must be removed after Cloud B -> Local')
  pass('card.migrate Cloud A -> Cloud B (async poll), offline-target rollback, and Cloud B -> Local Mac')

  // --- 4e. Employee Migration Authorization & Safety Guards ---
  const secretary = await f.create('秘书', 'secretary')
  const secretaryToken = await f.token(secretary.id)
  const governor = await f.create('总管', 'governor')
  const governorToken = await f.token(governor.id)
  const manager = await f.create('主管', 'manager')
  const managerToken = await f.token(manager.id)
  // Secretary stays local-only
  await deny('card.migrate', { id: secretary.id, hostId: hostA.id, wait: true })
  // Secretary cannot migrate a Secretary (operator-only)
  await deny('card.migrate', { id: secretary.id, hostId: null, folderName: 'sec-moved', wait: true }, secretaryToken)
  // Ordinary employee & manager rejected
  await deny('card.migrate', { id: expert2.id, hostId: hostA.id, wait: true }, expertToken)
  await deny('card.migrate', { id: expert2.id, hostId: hostA.id, wait: true }, managerToken)
  // Governor without hostRights rejected from cloud target
  await deny('card.migrate', { id: expert2.id, hostId: hostA.id, wait: true }, governorToken)
  // Isolated employee fails closed on cloud target
  await rpc('card.access-mode', { id: expert2.id, mode: 'isolated' })
  await deny('card.migrate', { id: expert2.id, hostId: hostA.id, wait: true })
  pass('card.migrate authorization & safety guards (Secretary local-only/user-only, Employee/Manager denied, Governor hostRights, isolated fail-closed)')

  // --- 4f. Group & Bot Channel Migration (Local -> Cloud A -> Cloud B -> Local + trash + rollback + legacy) ---
  // Add a second file and trash it so we prove .aexus-bot/trash/ migrates intact!
  await rpc('conversation.file', {
    conversation: 'group:' + botChan1.id,
    operation: 'write',
    path: 'draft-to-trash.md',
    content: 'recoverable draft',
    create: true,
  })
  const trashInfo = await rpc('conversation.file', {
    conversation: 'group:' + botChan1.id,
    operation: 'info',
    path: 'draft-to-trash.md',
  })
  await rpc('conversation.file-trash', {
    conversation: 'group:' + botChan1.id,
    files: [{ path: '@workspace/draft-to-trash.md', version: trashInfo.version }],
  })
  assert.equal((await rpc('conversation.files', { conversation: 'group:' + botChan1.id, state: 'trash' })).total, 1)

  const oldBotChanLocalDir = botChan1.storage.directory
  const chatDry = await rpc('chat.migrate', { id: botChan1.id, hostId: hostA.id, dryRun: true })
  assert.equal(chatDry.dryRun, true)
  assert.equal(chatDry.entityKind, 'bot-channel')
  assert.ok(chatDry.estimatedFiles >= 2)

  // Non-admin (employee / governor) cannot migrate groups or bot channels
  await deny('chat.migrate', { id: botChan1.id, hostId: hostA.id, wait: true }, expertToken)
  await deny('chat.migrate', { id: botChan1.id, hostId: hostA.id, wait: true }, governorToken)

  // Local -> Local migration preserves .aexus-bot/trash/ atomically via CoW!
  const cmLocal = await rpc('chat.migrate', { id: botChan1.id, hostId: null, folderName: 'daily-news-briefing-v2', wait: true })
  assert.equal(cmLocal.job.status, 'completed', cmLocal.job.error)
  assert.equal(path.basename(cmLocal.group.storage.directory), 'daily-news-briefing-v2')
  assert.equal((await rpc('conversation.files', { conversation: 'group:' + botChan1.id, state: 'trash' })).total, 1)
  assert.ok(!fs.existsSync(oldBotChanLocalDir), 'Original local folder cleaned up after Local -> Local')
  const localV2Dir = cmLocal.group.storage.directory

  // Local -> Cloud Host A
  const cm1 = await rpc('chat.migrate', { id: botChan1.id, hostId: hostA.id, wait: true, clientRequestId: 'chat-mig-to-a' })
  assert.equal(cm1.job.status, 'completed', cm1.job.error)
  assert.equal(cm1.group.id, botChan1.id)
  assert.equal(cm1.group.storage.kind, 'remote')
  assert.equal(cm1.group.storage.hostId, hostA.id)
  assert.ok(!fs.existsSync(localV2Dir), 'Old local Bot Channel folder must be removed post-commit')

  // Idempotent retry on chat.migrate returns same completed job
  const cm1Retry = await rpc('chat.migrate', { id: botChan1.id, hostId: hostA.id, wait: true, clientRequestId: 'chat-mig-to-a' })
  assert.equal(cm1Retry.job.jobId, cm1.job.jobId)

  // Verify published @workspace attachment survived!
  const readAfterMig = await rpc('chat.file', {
    id: botChan1.id,
    path: '@workspace/reports/2026-12-01/briefing-today.md',
    operation: 'read',
  })
  assert.equal(readAfterMig.content, '# 每日新闻简报\n\nCloud-generated report!\n')

  // Offline target rollback on chat.migrate
  const cloudAChanDir = cm1.group.storage.directory
  await deny('chat.migrate', { id: botChan1.id, hostId: hostOffline.id, wait: true })
  assert.equal((await rpc('chat.get', { id: botChan1.id })).storage.hostId, hostA.id)
  assert.ok(fs.existsSync(path.join(cloudAChanDir, 'reports', '2026-12-01', 'briefing-today.md')))

  // Cloud Host A -> Cloud Host B (async wait:false + chat.migrate-status)
  const cm2Start = await rpc('chat.migrate', { id: botChan1.id, hostId: hostB.id, wait: false })
  const cm2Done = await f.until(async () => {
    const st = await rpc('chat.migrate-status', { jobId: cm2Start.job.jobId })
    if (st.status === 'failed') throw Error('chat.migrate A->B failed: ' + st.error)
    return st.status === 'completed' ? st : null
  }, 'chat.migrate A->B')
  assert.equal(cm2Done.to.hostId, hostB.id)
  assert.ok(!fs.existsSync(cloudAChanDir))

  // Cloud Host B -> Local Mac
  const cm3 = await rpc('chat.migrate', { id: botChan1.id, hostId: null, wait: true })
  assert.equal(cm3.job.status, 'completed', cm3.job.error)
  assert.equal(cm3.group.storage.kind, 'local')
  assert.equal(
    (await rpc('chat.file', { id: botChan1.id, path: '@workspace/reports/2026-12-01/briefing-today.md', operation: 'read' })).content,
    '# 每日新闻简报\n\nCloud-generated report!\n',
  )

  // Legacy group (no group.storage, using APP_HOME/conversation-workspaces/group/<id>/) -> Cloud Host A
  await f.stop()
  const groupsFile = path.join(f.env.AEXUS_BOT_HOME, 'chats', 'groups.json')
  const groupsData = JSON.parse(fs.readFileSync(groupsFile, 'utf8'))
  const legacyId = 'cg_11111111-2222-4333-8444-555555555555'
  const legacyWrapper = path.join(f.env.AEXUS_BOT_HOME, 'conversation-workspaces', 'group', legacyId)
  const legacyDataDir = path.join(legacyWrapper, 'Legacy Folder')
  fs.mkdirSync(legacyDataDir, { recursive: true })
  fs.writeFileSync(path.join(legacyWrapper, 'workspace.json'), JSON.stringify({ version: 1, folderName: 'Legacy Folder', members: {} }))
  fs.writeFileSync(path.join(legacyDataDir, 'legacy.txt'), 'Preserved legacy group file')
  groupsData.groups.push({
    id: legacyId,
    ownerId: expert1.id,
    adminIds: [],
    name: '历史遗留群',
    memberIds: [expert1.id],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    revision: 1,
    readSequence: 0,
    lastIncomingSequence: 0,
  })
  fs.writeFileSync(groupsFile, JSON.stringify(groupsData, null, 2))
  await f.start()

  const legMig = await rpc('chat.migrate', { id: legacyId, hostId: hostA.id, wait: true })
  assert.equal(legMig.job.status, 'completed', legMig.job.error)
  assert.equal(legMig.group.storage.kind, 'remote')
  assert.equal(legMig.group.storage.hostId, hostA.id)
  assert.equal(
    (await rpc('conversation.file', { conversation: 'group:' + legacyId, operation: 'read', path: 'legacy.txt' })).content,
    'Preserved legacy group file',
  )
  assert.ok(!fs.existsSync(legacyWrapper), 'Legacy conversation-workspaces wrapper must be cleaned post-commit')
  pass('chat.migrate Local -> Cloud A -> Cloud B -> Local, .aexus-bot/trash preservation, offline rollback, legacy layout migration, and authorization guards')

  console.log(`\nALL ${passed.length} STORAGE MIGRATION CORE TEST SUITES PASSED`)
} finally {
  await f?.close()
}
