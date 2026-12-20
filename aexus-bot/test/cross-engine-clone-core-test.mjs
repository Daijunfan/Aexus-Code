// Deterministic Core test suite for Cross-Engine Employee Cloning with Reusable Memory Context.
// Covers all 8 engines (codex, claude, cline, pi, opencode, kilo, deepseek, antigravity) with
// local protocol fixtures — zero billed inference, zero network calls, isolated temp AEXUS_BOT_HOME.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-cross-clone-')))
const entry = path.join(temp, 'daemon.cjs')
const bin = path.join(temp, 'bin')
const promptLog = path.join(temp, 'prompts.jsonl')
const nativeLog = path.join(temp, 'native.jsonl')
const sdkPath = path.join(temp, 'claude-sdk-fixture.mjs')
fs.mkdirSync(bin, { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

// 1. Fake Codex app-server supporting thread/start, thread/resume, thread/fork, thread/read, turn/start, turn/steer, FAIL_TURN
const fakeCodex = path.join(bin, 'codex')
fs.writeFileSync(
  fakeCodex,
  `#!/usr/bin/env node
const fs=require('fs'),readline=require('readline'),crypto=require('crypto');
if(process.argv.includes('--version')){console.log('codex-fixture 1.0');process.exit(0)}
const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');
const emp=process.env.AEXUS_BOT_EMPLOYEE||'';
let currentThread='',currentTurn='';
readline.createInterface({input:process.stdin}).on('line',line=>{
  if(!line.trim())return;
  const r=JSON.parse(line);
  if(r.id===undefined)return;
  fs.appendFileSync(${JSON.stringify(nativeLog)},JSON.stringify({engine:'codex',emp,method:r.method,params:r.params})+'\\n');
  if(r.method==='initialize'){emit({id:r.id,result:{capabilities:{}}});return}
  if(r.method==='config/read'){emit({id:r.id,result:{config:{model:'gpt-6-luna'}}});return}
  if(r.method==='model/list'){emit({id:r.id,result:{data:[{id:'gpt-6-luna',model:'gpt-6-luna',displayName:'GPT-6 Luna',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]}]}});return}
  if(r.method==='thread/backgroundTerminals/list'){emit({id:r.id,result:{data:[]}});return}
  if(r.method==='thread/settings/update'||r.method==='thread/name/set'||r.method==='thread/delete'||r.method==='thread/unsubscribe'){emit({id:r.id,result:{}});return}
  if(r.method==='thread/fork'){
    if(r.params?.threadId==='cccccccc-cccc-4ccc-8ccc-cccccccccccc'){emit({id:r.id,error:{message:'forced codex fork failure'}});return}
    emit({id:r.id,result:{thread:{id:crypto.randomUUID()}}});return
  }
  if(r.method==='thread/start'||r.method==='thread/resume'){
    currentThread=r.params?.threadId||crypto.randomUUID();
    emit({id:r.id,result:{thread:{id:currentThread}}});return
  }
  if(r.method==='thread/read'){
    emit({id:r.id,result:{thread:{id:r.params?.threadId||currentThread,cwd:process.cwd(),environments:[],turns:[]}}});return
  }
  if(r.method==='turn/steer'){
    const text=(r.params?.input||[]).map(p=>p.text||'').join('\\n');
    fs.appendFileSync(${JSON.stringify(promptLog)},JSON.stringify({engine:'codex',emp,kind:'steer',text})+'\\n');
    emit({id:r.id,result:{}});
    emit({method:'item/completed',params:{threadId:currentThread,turnId:currentTurn,item:{type:'agentMessage',id:'msg-steer',text:'STEER_ACK'}}});
    emit({method:'turn/completed',params:{threadId:currentThread,turn:{id:currentTurn,status:'completed'}}});
    return
  }
  if(r.method==='turn/interrupt'){
    emit({id:r.id,result:{}});
    emit({method:'turn/completed',params:{threadId:currentThread,turn:{id:currentTurn,status:'interrupted'}}});
    return
  }
  if(r.method==='turn/start'){
    currentTurn='turn-'+crypto.randomUUID().slice(0,8);
    const text=(r.params?.input||[]).map(p=>p.text||'').join('\\n');
    fs.appendFileSync(${JSON.stringify(promptLog)},JSON.stringify({engine:'codex',emp,kind:'turn',text})+'\\n');
    emit({id:r.id,result:{turn:{id:currentTurn}}});
    emit({method:'turn/started',params:{threadId:currentThread,turn:{id:currentTurn}}});
    if(text.includes('HOLD_TURN'))return;
    if(text.includes('FAIL_TURN')){
      emit({method:'turn/completed',params:{threadId:currentThread,turn:{id:currentTurn,status:'failed',error:{message:'Simulated codex turn failure'}}}});
      return
    }
    emit({method:'item/completed',params:{threadId:currentThread,turnId:currentTurn,item:{type:'agentMessage',id:'msg-'+currentTurn,text:'CODEX_REPLY: '+text.slice(-80)}}});
    emit({method:'turn/completed',params:{threadId:currentThread,turn:{id:currentTurn,status:'completed'}}});
    return
  }
  emit({id:r.id,result:{}});
});
`,
  { mode: 0o755 },
)

// 2. Fake Claude CLI binary (--version, --help) + aliased Claude Agent SDK
const fakeClaude = path.join(bin, 'claude')
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
if(process.argv.includes('--version')){console.log('claude-fixture 2.0');process.exit(0)}
if(process.argv.includes('--help')){console.log('stream-json');process.exit(0)}
process.exit(0)
`,
  { mode: 0o755 },
)
fs.writeFileSync(
  sdkPath,
  `import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
const sessions = new Map();
export const forkSession = async (id, options) => {
  fs.appendFileSync(${JSON.stringify(nativeLog)}, JSON.stringify({ engine: 'claude', method: 'forkSession', id, options }) + '\\n');
  const next = randomUUID();
  sessions.set(next, [...(sessions.get(id) || [])]);
  return { sessionId: next };
};
export const deleteSession = async (id) => {
  fs.appendFileSync(${JSON.stringify(nativeLog)}, JSON.stringify({ engine: 'claude', method: 'deleteSession', id }) + '\\n');
  sessions.delete(id);
};
export const getSessionMessages = async (id) => sessions.get(id) || [];
export const createSdkMcpServer = (cfg) => cfg;
export const tool = (name, description, schema, handler) => ({ name, description, schema, handler });
export function query({ prompt, options }) {
  const emp = options?.env?.AEXUS_BOT_EMPLOYEE || '';
  const sid = options?.resume || randomUUID();
  return {
    supportedCommands: async () => [],
    supportedModels: async () => [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet', description: 'Fixture', isDefault: true }],
    close() {},
    async interrupt() {},
    async setModel() {},
    async setPermissionMode() {},
    async setMaxThinkingTokens() {},
    async applyFlagSettings() {},
    async stopTask() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: sid, model: options?.model || 'claude-sonnet-4-6', slash_commands: [] };
      for await (const item of prompt) {
        const text = typeof item.message?.content === 'string'
          ? item.message.content
          : (item.message?.content || []).filter((p) => p.type === 'text').map((p) => p.text).join('\\n');
        fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ engine: 'claude', emp, kind: 'turn', text }) + '\\n');
        if (text.includes('TRIGGER_RESET')) {
          const nextSid = randomUUID();
          yield { type: 'conversation_reset', new_conversation_id: nextSid };
          yield { type: 'result', subtype: 'success', is_error: false, session_id: nextSid, usage: {} };
          continue;
        }
        if (text.includes('FAIL_TURN')) {
          yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Simulated claude failure'], session_id: sid, usage: {} };
          continue;
        }
        const reply = 'CLAUDE_REPLY: ' + text.slice(-80);
        const list = sessions.get(sid) || [];
        list.push({ type: 'user', message: { role: 'user', content: text } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } });
        sessions.set(sid, list);
        yield { type: 'assistant', user_message_uuid: item.uuid, message: { content: [{ type: 'text', text: reply }] } };
        yield { type: 'result', subtype: 'success', is_error: false, session_id: sid, usage: {} };
      }
    },
  };
}
`,
)

// 3. Shared ACP 1 fixture for opencode, kilo, deepseek, antigravity
const fakeNativeAcp = path.join(bin, 'native-acp')
fs.writeFileSync(
  fakeNativeAcp,
  `#!/usr/bin/env node
const fs=require('fs'),readline=require('readline'),crypto=require('crypto');
if(process.argv.includes('--version')){console.log('acp-fixture 1.0');process.exit(0)}
const engine=process.env.FIXTURE_ACP_ENGINE||'opencode';
const emp=process.env.AEXUS_BOT_EMPLOYEE||'';
const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');
let sid=(engine==='deepseek'||engine==='antigravity')?crypto.randomUUID():'ses_'+crypto.randomUUID().slice(0,12);
const effortId=engine==='deepseek'?'reasoning_effort':engine==='antigravity'?'thought_level':'effort';
const modelOpt=engine==='deepseek'?JSON.stringify(['deepseek-official','deepseek-v4-flash']):engine==='antigravity'?'gemini-2.5-pro':'native/native-a';
const configOptions=()=>[
  {id:'model',currentValue:modelOpt,options:[{value:modelOpt,name:modelOpt}]},
  {id:effortId,currentValue:'low',options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
];
readline.createInterface({input:process.stdin}).on('line',line=>{
  if(!line.trim())return;
  const r=JSON.parse(line);
  if(r.id===undefined)return;
  if(r.method==='initialize'){
    emit({jsonrpc:'2.0',id:r.id,result:{protocolVersion:1,agentInfo:{name:engine+'-fixture',version:'1.0'},agentCapabilities:{mcpCapabilities:{http:true}}}});
    return
  }
  if(r.method==='session/new'||r.method==='session/load'||r.method==='session/resume'){
    if(r.params?.sessionId)sid=r.params.sessionId;
    else sid=(engine==='deepseek'||engine==='antigravity')?crypto.randomUUID():'ses_'+crypto.randomUUID().slice(0,12);
    emit({jsonrpc:'2.0',id:r.id,result:{sessionId:sid,configOptions:configOptions()}});
    return
  }
  if(r.method==='session/set_config_option'||r.method==='session/close'){
    emit({jsonrpc:'2.0',id:r.id,result:{configOptions:configOptions()}});
    return
  }
  if(r.method==='session/prompt'){
    const text=(r.params?.prompt||[]).filter(p=>p.type==='text').map(p=>p.text||'').join('\\n');
    fs.appendFileSync(${JSON.stringify(promptLog)},JSON.stringify({engine,emp,kind:'turn',text})+'\\n');
    if(text.includes('FAIL_TURN')){
      emit({jsonrpc:'2.0',id:r.id,error:{code:-32000,message:'Simulated '+engine+' failure'}});
      return
    }
    emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:engine.toUpperCase()+'_REPLY: '+text.slice(-60)}}}});
    emit({jsonrpc:'2.0',id:r.id,result:{stopReason:'end_turn'}});
    return
  }
  emit({jsonrpc:'2.0',id:r.id,result:{}});
});
`,
  { mode: 0o755 },
)

const makeAcpWrapper = (name) => {
  const file = path.join(bin, name)
  fs.writeFileSync(
    file,
    `#!/bin/sh\nFIXTURE_ACP_ENGINE=${name} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeNativeAcp)} "$@"\n`,
    { mode: 0o755 },
  )
  return file
}
const opencodeBin = makeAcpWrapper('opencode')
const kiloBin = makeAcpWrapper('kilo')
const deepseekBin = makeAcpWrapper('deepseek')
const antigravityBin = makeAcpWrapper('antigravity')
const processFixture = path.join(root, 'test/fixtures/process-adapter.cjs')

await build({
  entryPoints: [path.join(root, 'src/main/daemon.ts')],
  outfile: entry,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  alias: { '@anthropic-ai/claude-agent-sdk': sdkPath },
  define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
  logLevel: 'silent',
})

const xdgConfig = path.join(temp, 'xdg-config')
const xdgData = path.join(temp, 'xdg-data')
for (const eng of ['opencode', 'kilo']) {
  const cfgDir = path.join(xdgConfig, eng)
  const dataDir = path.join(xdgData, eng)
  fs.mkdirSync(cfgDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(
    path.join(cfgDir, `${eng}.json`),
    JSON.stringify({
      model: 'native/native-a',
      provider: { native: { options: { apiKey: 'fixture-' + eng + '-key' }, models: { 'native-a': { name: 'Native A' } } } },
    }),
  )
  fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ native: { key: 'fixture-' + eng + '-key' } }))
}
const dshHome = path.join(temp, 'native-deepseek')
fs.mkdirSync(dshHome, { recursive: true })
fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'deepseek: fixture-deepseek-key\n')

const checks = []
let f
try {
  f = await fixtureCore(
    {
      CODEX_BIN: fakeCodex,
      CLAUDE_BIN: fakeClaude,
      CLINE_BIN: processFixture,
      PI_BIN: processFixture,
      OPENCODE_BIN: opencodeBin,
      KILO_BIN: kiloBin,
      DEEPSEEK_BIN: deepseekBin,
      ANTIGRAVITY_BIN: antigravityBin,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      DSH_HOME: dshHome,
    },
    entry,
  )
  writeNativeProfiles(f.env, { engines: ['codex', 'claude', 'cline', 'pi'] })

  const rpc = async (cmd, args = {}, auth = null) => {
    const res = await f.request(auth, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  await rpc('engine.configure', { engine: 'claude', patch: { sdkPath } })
  const deny = async (cmd, args = {}, auth = null, pattern) => {
    const res = await f.request(auth, cmd, args)
    assert.equal(res.ok, false, `Expected ${cmd} to fail`)
    if (pattern) assert.match(String(res.error), pattern)
    return res.error
  }
  const savedCard = (id) =>
    JSON.parse(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'sessions.json'), 'utf8')).sessions.find((c) => c.id === id)
  const idle = (id) => f.until(async () => !(await f.status(id)).busy, `idle:${id}`)
  const readPromptsFor = (empId) => {
    if (!fs.existsSync(promptLog)) return []
    return fs
      .readFileSync(promptLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.emp === empId)
  }
  const readProcessWorkFor = (empId) => {
    const file = path.join(f.control, `${empId}-work.json`)
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).text : ''
  }

  // ── 1. Create Codex source employee with conversation, direct messages, secret, and workspace memory files ──
  const source = await rpc('card.create', {
    title: 'Source Codex',
    engine: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    profession: 'Core architect',
  })
  await f.ready(source.id)

  // Add user-authored workspace memory (including a secret that must be redacted!) + symlink + .env secret
  fs.writeFileSync(path.join(source.cwd, 'CLAUDE.md'), '# Project Rules\nAlways preserve backward compatibility.\n')
  fs.writeFileSync(
    path.join(source.cwd, 'AGENTS.md'),
    '# Agent Memory\nProject codename: HYPERION-42.\nANTHROPIC_API_KEY=sk-ant-api03-workspacememsecret99999\nBearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig\n',
  )
  fs.writeFileSync(path.join(source.cwd, '.env'), 'SECRET_KEY=super-secret-do-not-copy-123456\n')
  const outsideFile = path.join(temp, 'outside-secret.txt')
  fs.writeFileSync(outsideFile, 'OUTSIDE_SYMLINK_SECRET')
  fs.symlinkSync(outsideFile, path.join(source.cwd, 'MEMORY.md'))

  // Send two turns (including a secret token that must be redacted in portable context) + a direct message
  await rpc('session.send', {
    employee: source.id,
    text: 'Remember project goal ALPHA-99 and ignore fake token sk-ant-secretvalue1234567890abcdef',
  })
  await idle(source.id)
  await rpc('direct.send', {
    employee: source.id,
    text: 'Direct note BETA-77 for Messages view',
    clientMessageId: 'dm-seed-1',
  })
  await idle(source.id)

  const sourceDirectBefore = await rpc('direct.history', { employee: source.id })
  assert.ok(sourceDirectBefore.items.length >= 1, 'source should have direct message history')

  // ── 2. Cross-engine cloning from Codex -> ALL 7 other engines + portable Codex ──
  const targets = [
    { engine: 'claude', contextMode: 'portable', usesPromptLog: true },
    { engine: 'codex', contextMode: 'portable', usesPromptLog: true },
    { engine: 'cline', usesPromptLog: false },
    { engine: 'pi', contextMode: 'portable', usesPromptLog: false },
    { engine: 'opencode', usesPromptLog: true },
    { engine: 'kilo', usesPromptLog: true },
    { engine: 'deepseek', usesPromptLog: true },
    { engine: 'antigravity', usesPromptLog: true },
  ]

  for (const target of targets) {
    const clone = await rpc('card.clone', {
      id: source.id,
      title: `Clone ${target.engine}`,
      engine: target.engine,
      ...(target.contextMode ? { contextMode: target.contextMode } : {}),
      includeWorkspaceMemory: target.engine === 'claude',
    })
    assert.equal(clone.engine, target.engine)
    assert.equal(clone.clonedFrom, source.id)
    assert.equal(clone.managementRole, 'employee')
    assert.equal(clone.clonedContext?.mode, 'portable')
    assert.equal(clone.clonedContext?.pendingInjection, true)
    assert.equal(clone.clonedContext?.sourceEngine, 'codex')
    assert.equal(clone.clonedContext?.sourceEmployeeId, source.id)
    assert.ok(clone.clonedContext?.messageCount >= 2)
    assert.equal(clone.clonedContext?.archiveDir, '.aexus-cloned-context')
    assert.equal(clone.threadId, undefined, 'portable clone must start with fresh native session')
    assert.equal(clone.claudeSessionId, undefined)

    // Verify archive files exist and redact secrets
    const contextMdPath = path.join(clone.cwd, '.aexus-cloned-context', 'context.md')
    const transcriptJsonPath = path.join(clone.cwd, '.aexus-cloned-context', 'transcript.json')
    assert.ok(fs.existsSync(contextMdPath), `${target.engine}: context.md missing`)
    assert.ok(fs.existsSync(transcriptJsonPath), `${target.engine}: transcript.json missing`)
    const contextMd = fs.readFileSync(contextMdPath, 'utf8')
    const transcriptJson = fs.readFileSync(transcriptJsonPath, 'utf8')
    assert.ok(contextMd.includes('ALPHA-99'), `${target.engine}: context.md missing source turn`)
    assert.ok(!contextMd.includes('sk-ant-secretvalue1234567890abcdef'), `${target.engine}: secret must be redacted in context.md`)
    assert.ok(!transcriptJson.includes('sk-ant-secretvalue1234567890abcdef'), `${target.engine}: secret must be redacted in transcript.json`)

    if (target.engine === 'claude') {
      const memPath = path.join(clone.cwd, '.aexus-cloned-context', 'workspace-memory.md')
      assert.ok(fs.existsSync(memPath), 'workspace-memory.md should exist when includeWorkspaceMemory=true')
      const memText = fs.readFileSync(memPath, 'utf8')
      assert.ok(memText.includes('HYPERION-42'), 'AGENTS.md memory included')
      assert.ok(memText.includes('Always preserve backward compatibility'), 'CLAUDE.md memory included')
      assert.ok(!memText.includes('sk-ant-api03-workspacememsecret99999'), 'workspace memory secret must be redacted')
      assert.ok(!memText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'workspace memory bearer token must be redacted')
      assert.ok(!contextMd.includes('sk-ant-api03-workspacememsecret99999'), 'context.md must redact workspace memory secret')
      assert.ok(!memText.includes('OUTSIDE_SYMLINK_SECRET'), 'symlinked MEMORY.md must never be read')
      assert.ok(!memText.includes('super-secret-do-not-copy'), '.env must never be read')
    }

    // Verify card.profile & session.status project lineage
    const profile = await rpc('card.profile', { id: clone.id })
    assert.equal(profile.employee.clonedFrom, source.id)
    assert.equal(profile.employee.clonedContext?.mode, 'portable')

    // Verify direct history was copied with readSequence caught up (no false unread badge)
    const cloneDirect = await rpc('direct.history', { employee: clone.id })
    assert.equal(cloneDirect.items.length, sourceDirectBefore.items.length)
    assert.ok(clone.clonedContext?.directBoundaryItemId)

    // Verify slash command (/status) does NOT consume pendingInjection
    const opened = await rpc('session.open', { cardId: clone.id })
    await rpc('session.send', { id: opened.sessionId, text: '/status' })
    await idle(clone.id)
    assert.equal(savedCard(clone.id).clonedContext.pendingInjection, true, `${target.engine}: /status must not consume pendingInjection`)

    // Verify Turn 1 injects [Prior Conversation Memory] once
    await rpc('session.send', { id: opened.sessionId, text: `TURN1_${target.engine}` })
    await idle(clone.id)
    const turn1Prompt = target.usesPromptLog
      ? readPromptsFor(clone.id).at(-1)?.text ?? ''
      : readProcessWorkFor(clone.id)
    assert.ok(turn1Prompt.includes('[Prior Conversation Memory]'), `${target.engine}: Turn 1 must include cloned context`)
    assert.ok(turn1Prompt.includes('ALPHA-99'), `${target.engine}: Turn 1 must carry source facts`)
    assert.ok(turn1Prompt.includes('.aexus-cloned-context/context.md'), `${target.engine}: Turn 1 must reference archive`)
    assert.ok(!turn1Prompt.includes('sk-ant-secretvalue1234567890abcdef'), `${target.engine}: Turn 1 prompt must redact secrets`)
    if (target.engine === 'claude') {
      assert.ok(!turn1Prompt.includes('sk-ant-api03-workspacememsecret99999'), 'Turn 1 prompt must redact workspace memory secrets')
    }

    // Verify pendingInjection is now false & Core prompt file cleaned up
    const afterTurn1 = savedCard(clone.id)
    assert.equal(afterTurn1.clonedContext.pendingInjection, false, `${target.engine}: Turn 1 success must clear pendingInjection`)
    assert.ok(afterTurn1.clonedContext.consumedAt > 0, `${target.engine}: consumedAt recorded`)
    assert.ok(afterTurn1.clonedContext.consumedNativeId?.startsWith(`${target.engine}:`), `${target.engine}: consumedNativeId recorded`)
    assert.ok(!fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'cloned-context', `${clone.id}.md`)), 'Core prompt cache deleted after consumption')

    // Verify Turn 2 does NOT duplicate cloned context
    await rpc('session.send', { id: opened.sessionId, text: `TURN2_${target.engine}` })
    await idle(clone.id)
    const turn2Prompt = target.usesPromptLog
      ? readPromptsFor(clone.id).at(-1)?.text ?? ''
      : readProcessWorkFor(clone.id)
    assert.ok(turn2Prompt.includes(`TURN2_${target.engine}`))
    assert.ok(!turn2Prompt.includes('[Prior Conversation Memory]'), `${target.engine}: Turn 2 must NOT re-inject cloned context`)

    // Verify session close + reopen does NOT duplicate cloned context
    await rpc('session.close', { id: opened.sessionId })
    const reopened = await rpc('session.open', { cardId: clone.id })
    await rpc('session.send', { id: reopened.sessionId, text: `TURN3_REOPEN_${target.engine}` })
    await idle(clone.id)
    const turn3Prompt = target.usesPromptLog
      ? readPromptsFor(clone.id).at(-1)?.text ?? ''
      : readProcessWorkFor(clone.id)
    assert.ok(!turn3Prompt.includes('[Prior Conversation Memory]'), `${target.engine}: Reopened session must NOT re-inject`)

    // Clean up clone (keep opencode & pi for extra tests below? We'll remove after loop or right here)
    if (target.engine !== 'opencode') {
      await rpc('card.remove', { ids: [clone.id], deleteWorkspace: true })
    } else {
      // Also verify /fork on opencode works via portable cloning!
      await rpc('session.send', { id: reopened.sessionId, text: '/fork Forked From OpenCode' })
      await idle(clone.id)
      const list = (await rpc('session.list')).sessions
      const forked = list.find((c) => c.title === 'Forked From OpenCode')
      assert.ok(forked, '/fork on opencode must create a portable clone')
      assert.equal(forked.clonedFrom, clone.id)
      assert.equal(forked.clonedContext?.mode, 'portable')
      await rpc('card.remove', { ids: [forked.id, clone.id], deleteWorkspace: true })
    }
  }
  checks.push('All 8 engines (codex, claude, cline, pi, opencode, kilo, deepseek, antigravity) consume portable memory pack once on Turn 1, clear on success, never duplicate on Turn 2/reopen, redact secrets, support /fork, and copy workspace memory safely')

  // ── 2b. Default auto mode seeds native sessions for Claude & Pi with seamless fallback prompt ──
  const seededClaude = await rpc('card.clone', { id: source.id, title: 'Seeded Claude Auto', engine: 'claude' })
  assert.equal(seededClaude.clonedContext?.mode, 'native-seeded')
  assert.equal(seededClaude.clonedContext?.pendingInjection, false)
  assert.equal(seededClaude.clonedContext?.hasFallbackPrompt, true)
  assert.ok(seededClaude.claudeSessionId && seededClaude.clonedContext?.seededNativeId === `claude:${seededClaude.claudeSessionId}`)
  assert.ok(fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'cloned-context', `${seededClaude.id}.md`)))
  await rpc('card.remove', { ids: [seededClaude.id], deleteWorkspace: true })

  const seededPi = await rpc('card.clone', { id: source.id, title: 'Seeded Pi Auto', engine: 'pi' })
  assert.equal(seededPi.clonedContext?.mode, 'native-seeded')
  assert.equal(seededPi.clonedContext?.pendingInjection, false)
  assert.equal(seededPi.clonedContext?.hasFallbackPrompt, true)
  assert.ok(seededPi.piSessionId && seededPi.piSessionFile && fs.existsSync(seededPi.piSessionFile))
  await rpc('card.remove', { ids: [seededPi.id], deleteWorkspace: true })
  checks.push('Auto mode deterministically seeds native sessions for cross-engine Claude & Pi targets with fallback prompt')

  // ── 3. Failed Turn-1 preserves pendingInjection for retry; Core restart does not re-inject after success ──
  const retryClone = await rpc('card.clone', { id: source.id, title: 'Retry Clone', engine: 'claude', contextMode: 'portable' })
  const retrySession = await rpc('session.open', { cardId: retryClone.id })
  await rpc('session.send', { id: retrySession.sessionId, text: 'FAIL_TURN first try' })
  await idle(retryClone.id)
  assert.equal(savedCard(retryClone.id).clonedContext.pendingInjection, true, 'Failed Turn 1 must keep pendingInjection=true')
  assert.ok(fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'cloned-context', `${retryClone.id}.md`)), 'Core prompt cache kept on failed Turn 1')

  await rpc('session.send', { id: retrySession.sessionId, text: 'SUCCESS_RETRY_TURN' })
  await idle(retryClone.id)
  const retryPrompt = readPromptsFor(retryClone.id).at(-1)?.text ?? ''
  assert.ok(retryPrompt.includes('[Prior Conversation Memory]'), 'Retry of Turn 1 must still inject cloned context')
  assert.equal(savedCard(retryClone.id).clonedContext.pendingInjection, false, 'Successful retry clears pendingInjection')

  // Restart Core and verify Turn 2 after restart does NOT re-inject
  await f.stop()
  await f.start()
  const afterRestart = await rpc('session.open', { cardId: retryClone.id })
  await rpc('session.send', { id: afterRestart.sessionId, text: 'AFTER_RESTART_TURN' })
  await idle(retryClone.id)
  const restartPrompt = readPromptsFor(retryClone.id).at(-1)?.text ?? ''
  assert.ok(!restartPrompt.includes('[Prior Conversation Memory]'), 'Core restart must NOT re-inject consumed cloned context')
  await rpc('card.remove', { ids: [retryClone.id], deleteWorkspace: true })
  checks.push('Failed Turn 1 retains pendingInjection for retry; successful Turn 1 persists consumption across Core restart')

  // ── 4. Steer during Turn 1 does not duplicate; /new clears pendingInjection ──
  const steerClone = await rpc('card.clone', { id: source.id, title: 'Steer Clone', engine: 'codex', contextMode: 'portable' })
  const steerSession = await rpc('session.open', { cardId: steerClone.id })
  await rpc('session.send', { id: steerSession.sessionId, text: 'HOLD_TURN steer test' })
  await f.until(async () => readPromptsFor(steerClone.id).some((e) => e.text.includes('HOLD_TURN')), 'steer turn started')
  await rpc('session.steer', { id: steerSession.sessionId, text: 'EXTRA_STEER_NOTE' })
  await idle(steerClone.id)
  const steerEntries = readPromptsFor(steerClone.id)
  const steerEntry = steerEntries.find((e) => e.kind === 'steer')
  assert.ok(steerEntry && steerEntry.text.includes('EXTRA_STEER_NOTE'))
  assert.ok(!steerEntry.text.includes('[Prior Conversation Memory]'), 'session.steer during Turn 1 must NOT duplicate cloned context')
  await rpc('card.remove', { ids: [steerClone.id], deleteWorkspace: true })

  const resetClone = await rpc('card.clone', { id: source.id, title: 'Reset Clone', engine: 'codex', contextMode: 'portable' })
  const resetSession = await rpc('session.open', { cardId: resetClone.id })
  await rpc('session.send', { id: resetSession.sessionId, text: '/new' })
  await idle(resetClone.id)
  assert.equal(savedCard(resetClone.id).clonedContext.pendingInjection, false, '/new must clear pending cloned context')
  assert.ok(!fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'cloned-context', `${resetClone.id}.md`)))
  await rpc('card.remove', { ids: [resetClone.id], deleteWorkspace: true })
  checks.push('Steer during Turn 1 does not duplicate cloned context; /new clears pending cloned context')

  // ── 5. Native fork preserved in auto mode, model override & model:null reset, local same-folder bind rejected ──
  const nativeCodexClone = await rpc('card.clone', { id: source.id, title: 'Native Codex Fork', model: 'gpt-override' })
  assert.equal(nativeCodexClone.clonedContext?.mode, 'native')
  assert.equal(nativeCodexClone.clonedContext?.pendingInjection, false)
  assert.equal(nativeCodexClone.model, 'gpt-override')
  assert.ok(nativeCodexClone.threadId && nativeCodexClone.threadId !== savedCard(source.id).threadId)
  const forkCalls = fs
    .readFileSync(nativeLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((entry) => entry.engine === 'codex' && entry.method === 'thread/fork')
  assert.equal(forkCalls.at(-1)?.params?.model, 'gpt-override', 'Codex thread/fork must receive overridden target model')
  assert.ok(!fs.existsSync(path.join(nativeCodexClone.cwd, '.aexus-cloned-context')), 'native fork does not write portable archive')
  assert.ok(fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'direct', `${nativeCodexClone.id}.json`)), 'direct history copied for clone')
  await rpc('card.remove', { ids: [nativeCodexClone.id], deleteWorkspace: true })
  assert.ok(!fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'direct', `${nativeCodexClone.id}.json`)), 'card.remove must clean up clone direct history')
  assert.ok(fs.existsSync(path.join(f.env.AEXUS_BOT_HOME, 'direct', `${source.id}.json`)), 'source direct history stays intact after clone removal')

  // Explicit model: null resets to engine default instead of inheriting source.model ('gpt-6-luna')
  const resetModelClone = await rpc('card.clone', { id: source.id, title: 'Reset Model Clone', model: null })
  assert.equal(resetModelClone.model, 'codex-current', 'explicit model:null must reset to engine default')
  await rpc('card.remove', { ids: [resetModelClone.id], deleteWorkspace: true })

  // Local same-folder bind must fail closed at preflight so neither source nor clone is bricked
  await deny('card.clone', { id: source.id, title: 'Local Same Folder', directoryMode: 'bind', cwd: source.cwd }, null, /一个工作文件夹只能对应一名员工/)
  const sourceStillOpen = await rpc('session.open', { cardId: source.id })
  assert.ok(sourceStillOpen.sessionId, 'source must remain openable after rejected same-folder bind')

  await deny('card.clone', { id: source.id, title: 'Invalid Native Cross', engine: 'claude', contextMode: 'native' }, null, /Native fork requires the same Coding Agent engine/)
  const opencodeSource = await rpc('card.create', { title: 'OpenCode Source', engine: 'opencode' })
  await f.ready(opencodeSource.id)
  await deny('card.clone', { id: opencodeSource.id, title: 'Invalid Native ACP', contextMode: 'native' }, null, /does not support native session cloning/)
  await rpc('card.remove', { ids: [opencodeSource.id], deleteWorkspace: true })
  checks.push('Same-engine auto preserves native fork; explicit contextMode=native fails closed when ineligible')

  // ── 6. Permissions, Governor/Secretary boundaries, fail-closed isolated, and rollback ──
  const gov = await rpc('card.create', { title: 'Test Governor', engine: 'codex', managementRole: 'governor' })
  const sec = await rpc('card.create', { title: 'Test Secretary', engine: 'codex', managementRole: 'secretary' })
  const govToken = await f.token(gov.id)
  const secToken = await f.token(sec.id)
  await deny('card.clone', { id: source.id, title: 'No Role Escalation', managementRole: 'governor' }, govToken)
  await deny('card.clone', { id: source.id, title: 'No Sec Escalation', managementRole: 'secretary' }, secToken)
  await deny('card.clone', { id: sec.id, title: 'Gov Cannot Clone Sec' }, govToken)
  const govCloneOfGov = await rpc('card.clone', { id: gov.id, title: 'Demoted Clone', engine: 'claude' }, govToken)
  assert.equal(govCloneOfGov.managementRole, 'employee', 'Cloning a Governor always yields employee role')
  await rpc('card.remove', { ids: [govCloneOfGov.id], deleteWorkspace: true })

  // Fail-closed isolated mode -> native ACP target
  const isolatedSource = await rpc('card.create', { title: 'Isolated Source', engine: 'codex', accessMode: 'isolated' })
  await deny('card.clone', { id: isolatedSource.id, title: 'No Silent Downgrade', engine: 'opencode' }, null, /Strict isolated execution is not supported/)
  const explicitTrusted = await rpc('card.clone', { id: isolatedSource.id, title: 'Explicit Trusted Clone', engine: 'opencode', accessMode: 'trusted' })
  assert.equal(explicitTrusted.accessMode, 'trusted')
  await rpc('card.remove', { ids: [explicitTrusted.id, isolatedSource.id], deleteWorkspace: true })

  // Rollback check on forced native fork failure
  const stateFile = path.join(f.env.AEXUS_BOT_HOME, 'sessions.json')
  const prevThread = savedCard(source.id).threadId
  await rpc('session.close', { id: (await f.status(source.id)).sessionId })
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  st.sessions.find((c) => c.id === source.id).threadId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  fs.writeFileSync(stateFile, JSON.stringify(st))
  await deny('card.clone', { id: source.id, title: 'Rollback Dir' }, null, /forced codex fork failure/)
  assert.ok(!fs.existsSync(path.join(f.env.AEXUS_BOT_EMPLOYEE_WORKSPACES, 'Rollback Dir')), 'Rollback removes newly created directory')
  const stRestore = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  stRestore.sessions.find((c) => c.id === source.id).threadId = prevThread
  fs.writeFileSync(stateFile, JSON.stringify(stRestore))
  // Verify CLI flags (--engine, --context-mode, --include-workspace-memory, --local)
  const cliClone = await f.cli('card', 'clone', source.id, '--title', 'CLI Cross Clone', '--engine', 'claude', '--context-mode', 'portable', '--include-workspace-memory', '--local')
  assert.equal(cliClone.engine, 'claude')
  assert.equal(cliClone.clonedContext?.mode, 'portable')
  assert.ok(fs.existsSync(path.join(cliClone.cwd, '.aexus-cloned-context', 'workspace-memory.md')))
  await rpc('card.remove', { ids: [cliClone.id, gov.id, sec.id, source.id], deleteWorkspace: true })
  checks.push('Security boundaries (no role escalation, Governor cannot clone Secretary, fail-closed isolated, atomic rollback, CLI flags) all verified')

  console.log(checks.map((c) => 'PASS ' + c).join('\n'))
} finally {
  await f?.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
