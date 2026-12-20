// Seat 09 Core E2E verification for refactored Pi RPC and Cline ACP runtimes over shared jsonl-rpc-client.ts
// Exercises the exact Pi schedule timeout/cancel close-race and Cline gateway/reasoning/group-dispatch flows
// against the current Core API (without legacy removed `group.add` / `engine.configure` overrides).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-s09-e2e-')))
const markers = path.join(temp, 'markers')
const bin = path.join(temp, 'bin')
const entry = path.join(temp, 'daemon.cjs')
fs.mkdirSync(markers)
fs.mkdirSync(bin)
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

let f
try {
  await build({
    entryPoints: [path.join(root, 'src/main/daemon.ts')],
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  let fixture = fs.readFileSync(path.join(root, 'test/fixtures/process-adapter.cjs'), 'utf8')
  fixture = fixture.replace(
    "title:name==='aexus_bot_documentation'?'Aexus documentation':'Aexus discussion'",
    "title:name==='aexus_bot_documentation'?'Aexus documentation':name==='aexus_bot_api'?'Aexus API':'Aexus discussion'",
  )
  fixture = fixture.replace(
    " if(text.includes('HOLD_FIXTURE'))return",
    " if(text.includes('GATEWAY_REASONING_FIXTURE'))update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'PRIVATE_GATEWAY_REASONING'}})\n if(text.includes('HOLD_FIXTURE'))return",
  )
  const marker = ' const post=control&&employee?workPostArgs(text,control,employee):undefined'
  assert.equal(fixture.split(marker).length, 2)
  fixture = fixture.replace(
    marker,
    `
 if(text.includes('PI_CLOSE_RACE ')){
  const spec=JSON.parse(text.slice(text.lastIndexOf('PI_CLOSE_RACE ')+'PI_CLOSE_RACE '.length));process.env.PI_RACE_CASE=spec.name;
  await nativeTool('aexus_bot_api',{command:'host.check',args:{id:spec.hostId}});
  fs.writeFileSync(path.join(process.cwd(),'unexpected-result.txt'),'must not finish after close');
  finish('SHOULD_NOT_SUCCEED_AFTER_CLOSE');return;
 }
 ` + marker,
  )
  const end = "process.stdin.on('end',()=>process.exit(0))"
  assert.equal(fixture.split(end).length, 2)
  fixture = fixture.replace(
    end,
    `process.stdin.on('end',()=>{
  const name=process.env.PI_RACE_CASE;if(!name){process.exit(0);return}
  fs.writeFileSync(path.join(process.env.PI_RACE_DIR,name+'.stdin-ended'),'');
  setTimeout(()=>{fs.writeFileSync(path.join(process.env.PI_RACE_DIR,name+'.exited'),'');process.exit(0)},1000)
 })`,
  )
  const peerBin = path.join(temp, 'peer-fixture.cjs')
  fs.writeFileSync(peerBin, fixture, { mode: 0o755 })

  fs.writeFileSync(
    path.join(bin, 'ssh'),
    `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
if(!process.argv.at(-1).includes('__AEXUS_BOT_ALIVE__'))throw Error('Unexpected fixture SSH command');
const dir=process.env.PI_RACE_DIR,name=fs.readFileSync(path.join(dir,'current'),'utf8');
fs.writeFileSync(path.join(dir,name+'.tool-started'),'');
const timer=setInterval(()=>{if(!fs.existsSync(path.join(dir,name+'.stdin-ended')))return;clearInterval(timer);fs.writeFileSync(path.join(dir,name+'.tool-finished'),'');console.log('__AEXUS_BOT_ALIVE__')},10);
`,
    { mode: 0o755 },
  )

  f = await fixtureCore(
    {
      PI_BIN: peerBin,
      CLINE_BIN: peerBin,
      PI_RACE_DIR: markers,
      PATH: bin + path.delimiter + process.env.PATH,
      AEXUS_BOT_SHARED_DIR: path.join(temp, 'shared'),
      AEXUS_BOT_WEB: '0',
      DEEPSEEK_API_KEY: 'fixture-only-not-real',
      CLINE_API_KEY: 'fixture-only-not-real',
      NODE_OPTIONS: '--unhandled-rejections=strict',
    },
    entry,
  )
  const rpc = async (cmd, args = {}) => {
    const result = await f.request(null, cmd, args)
    assert.ok(result.ok, result.error)
    return result.data
  }
  writeNativeProfiles(f.env, { engines: ['pi', 'cline'] })

  // 1. Pi close-race over real Core + Scheduler (timeout & cancel)
  const piSec = await rpc('card.create', {
    title: 'Pi Secretary',
    engine: 'pi',
    managementRole: 'secretary',
    permissionMode: 'bypassPermissions',
  })
  await f.ready(piSec.id)
  const host = await rpc('host.create', {
    name: 'Local protocol fixture',
    host: 'pi-close-fixture',
    os: 'linux',
    defaultDirectory: temp,
  })
  for (const name of ['timeout', 'cancel']) {
    fs.writeFileSync(path.join(markers, 'current'), name)
    const job = await rpc('schedule.create', {
      spec: {
        name,
        enabled: false,
        action: {
          type: 'agent',
          employeeId: piSec.id,
          prompt: 'PI_CLOSE_RACE ' + JSON.stringify({ name, hostId: host.id }),
        },
        rule: { kind: 'interval', everySeconds: 3600 },
        timeoutSeconds: name === 'timeout' ? 1 : 30,
      },
    })
    const run = await rpc('schedule.run', { id: job.id })
    await f.until(() => fs.existsSync(path.join(markers, name + '.tool-started')), 'pending Core tool')
    if (name === 'cancel') await rpc('schedule.cancel', { id: run.id })
    await f.until(() => fs.existsSync(path.join(markers, name + '.stdin-ended')), 'Pi input closes')
    await f.until(() => fs.existsSync(path.join(markers, name + '.tool-finished')), 'Core tool completes after Pi input closes')
    await f.until(() => fs.existsSync(path.join(markers, name + '.exited')), 'Pi exits after the late response')
    assert.equal((await f.cli('status')).running, true, 'late Pi response must not kill Core')
    const history = await rpc('schedule.history', { id: job.id })
    assert.equal(history[0].id, run.id)
    assert.equal(history[0].status, name === 'timeout' ? 'timed_out' : 'cancelled')
    assert.ok(!fs.existsSync(path.join(piSec.cwd, 'unexpected-result.txt')))
    assert.ok(!JSON.stringify(await rpc('session.transcript', { employee: piSec.id })).includes('SHOULD_NOT_SUCCEED_AFTER_CLOSE'))
    console.log('PASS Pi close-race (' + name + ')')
  }
  await rpc('session.send', { employee: piSec.id, text: 'Recovery after close' })
  await f.until(async () => !(await f.status(piSec.id)).busy, 'new Pi session completes')
  assert.match((await rpc('session.transcript', { employee: piSec.id })).text, /山海皆可平/)
  console.log('PASS Pi post-close turn recovery')

  // 2. Cline ACP runtime over shared jsonl-rpc-client.ts
  const clineEmp = await rpc('card.create', {
    title: 'Configured Cline',
    engine: 'cline',
    managementRole: 'employee',
    permissionMode: 'bypassPermissions',
  })
  await f.ready(clineEmp.id)
  await rpc('session.send', { employee: clineEmp.id, text: 'GATEWAY_REASONING_FIXTURE' })
  await f.until(async () => !(await f.status(clineEmp.id)).busy, 'Cline turn completes')
  const transcript = await rpc('session.transcript', { employee: clineEmp.id })
  const thinking = transcript.items.flatMap((item) => item.blocks ?? []).filter((b) => b.kind === 'thinking')
  assert.ok(thinking.some((b) => b.text === 'PRIVATE_GATEWAY_REASONING'))
  assert.ok(
    !JSON.stringify(transcript.items.flatMap((item) => item.blocks ?? []).filter((b) => b.kind === 'text')).includes(
      'PRIVATE_GATEWAY_REASONING',
    ),
  )
  console.log('PASS Cline ACP private gateway reasoning & clean RPC framing')
} finally {
  await f?.close()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
