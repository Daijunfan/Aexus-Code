#!/usr/bin/env node
/**
 * Round 3 — Seat 03 Regression Suite (`test/seat-r3-03-coverage-and-slimming-test.mjs`)
 *
 * Covers:
 *   1. `R3-BLD-02`: `test/coverage-test.mjs` dispatch regex parity against `src/main/server.ts`
 *      regardless of formatted vs compact comma spacing (`(req.cmd, a)` vs `(req.cmd,a)`).
 *   2. `R3-BLD-03`: Every `[id, file]` in `src/main/api-documents.ts` `coreDocuments` exists on disk
 *      under the repository root and is explicitly included in `package.json` `build.files`.
 *   3. `R3-BLD-07`: `readApiDocument('core/chats')` in an isolated temporary `AEXUS_BOT_HOME`
 *      documents `chats.skill-list`, `chats.skill-get`, `chats.skill-save`, `chats.skill-delete`,
 *      `chats.board-quick-send`, and `chats.provider-modes`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')

// ---------------------------------------------------------------------------
// Test 1 (`R3-BLD-02`): Whitespace-tolerant Core dispatch checks against `server.ts`
// ---------------------------------------------------------------------------
{
  const domainFiles = fs
    .readdirSync(path.join(root, 'src/main/domains'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => 'domains/' + name)
  const commandFiles = fs
    .readdirSync(path.join(root, 'src/main/commands'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => 'commands/' + name)
  const realServerBundle = [
    'server.ts',
    'server-follow.ts',
    'channels.ts',
    'conversation-workspaces.ts',
    'bot-workers.ts',
    'bot-management.ts',
    'script-monitors.ts',
    ...commandFiles,
    ...domainFiles,
  ]
    .map((file) => fs.readFileSync(path.join(root, 'src/main', file), 'utf8'))
    .join('\n')

  const dispatchChecks = [
    ['MESSAGE_COLLABORATION_APIS', /return\s+messageCollaborationRequest\s*\(\s*req\.cmd\s*,\s*a\s*,\s*fileEndpoint\s*\)/],
    ['CONVERSATION_CONTROL_APIS guard', /CONVERSATION_CONTROL_APIS\.has\s*\(\s*req\.cmd\s*\)/],
    ['CONVERSATION_CONTROL_APIS call', /return\s+conversationControlRequest\s*\(\s*req\.cmd\s*,\s*a\s*\)/],
    ['CHANNEL_FETCH_APIS guard', /CHANNEL_FETCH_APIS\.has\s*\(\s*command\s*\)/],
    ['CHANNEL_FETCH_APIS call', /return\s+fetchChannelMessages\s*\(\s*command\s*,\s*args\s*\)/],
    ['QUESTION_COMMANDS call', /return\s+questionRequest\s*\(\s*req\.cmd\.slice\s*\(\s*9\s*\)\s*,\s*a\s*\)/],
    ['GROUP_COLLABORATION_APIS call', /return\s+groupCollaborationRequest\s*\(\s*command\s*,\s*a\s*,/],
    ['MESSAGE_STICKER_APIS call', /return\s+stickerRequest\s*\(\s*req\.cmd\s*,\s*a\s*\)/],
    ['WORKER_CONTROL_APIS guard', /WORKER_CONTROL_APIS\.has\s*\(\s*req\.cmd\s*\)/],
    ['WORKER_CONTROL_APIS call', /return\s+workerControlRequest\s*\(\s*req\.cmd\s*,\s*a\s*\)/],
  ]

  const compactVariant = realServerBundle.replace(/,\s+/g, ',')
  const spacedVariant = realServerBundle.replace(/,(?!\s)/g, ', ')

  for (const [label, regex] of dispatchChecks) {
    assert.match(realServerBundle, regex, `Real server sources must match ${label}`)
    assert.match(compactVariant, regex, `Compact comma variant must match ${label}`)
    assert.match(spacedVariant, regex, `Spaced comma variant must match ${label}`)
  }

  const coverageTestSource = fs.readFileSync(path.join(root, 'test/coverage-test.mjs'), 'utf8')
  assert.equal(
    coverageTestSource.includes('messageCollaborationRequest(req.cmd,a,fileEndpoint)'),
    false,
    'coverage-test.mjs must not regress to zero-space literal includes',
  )
  console.log('PASS Test 1 (R3-BLD-02): Core dispatch regexes match both spaced and compact server formatting')
}

// ---------------------------------------------------------------------------
// Test 2 (`R3-BLD-03`): `coreDocuments` in `src/main/api-documents.ts` vs disk & `package.json`
// ---------------------------------------------------------------------------
let parsedCoreDocuments = []
{
  const apiDocsSource = fs.readFileSync(path.join(root, 'src/main/api-documents.ts'), 'utf8')
  const start = apiDocsSource.indexOf('const coreDocuments=')
  const end = apiDocsSource.indexOf('] as const', start)
  assert.ok(start >= 0 && end > start, 'Expected coreDocuments block in src/main/api-documents.ts')
  const block = apiDocsSource.slice(start, end)
  parsedCoreDocuments = [...block.matchAll(/\['(core\/[^']+)','([^']+)'\]/g)].map((m) => [m[1], m[2]])
  assert.ok(parsedCoreDocuments.length >= 15, `Expected >= 15 coreDocuments entries, got ${parsedCoreDocuments.length}`)

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const buildFiles = new Set(pkg.build?.files ?? [])

  for (const [id, relFile] of parsedCoreDocuments) {
    const absFile = path.join(root, relFile)
    assert.equal(fs.existsSync(absFile), true, `coreDocuments entry ${id} -> ${relFile} missing on disk`)
    assert.equal(buildFiles.has(relFile), true, `coreDocuments entry ${id} -> ${relFile} missing from package.json build.files`)
  }
  console.log(`PASS Test 2 (R3-BLD-03): All ${parsedCoreDocuments.length} coreDocuments exist on disk and in package.json build.files`)
}

// ---------------------------------------------------------------------------
// Test 3 (`R3-BLD-07`): Isolated `readApiDocument('core/chats')` parity for @Skills & board-quick-send
// ---------------------------------------------------------------------------
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r3-03-docs-'))
  const home = path.join(temp, 'home')
  const resources = path.join(temp, 'resources')
  const plugins = path.join(temp, 'plugins')
  const entry = path.join(temp, 'api-documents.cjs')
  const envKeys = ['AEXUS_BOT_HOME', 'AEXUS_BOT_PACKAGE_ROOT', 'AEXUS_BOT_BUILTIN_PLUGINS', 'AEXUS_BOT_PLUGIN_DIRS']
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))

  try {
    fs.mkdirSync(resources, { recursive: true })
    fs.mkdirSync(plugins, { recursive: true })
    fs.writeFileSync(path.join(resources, 'package.json'), '{"name":"aexus-bot"}')
    for (const [, relFile] of parsedCoreDocuments) {
      const dst = path.join(resources, relFile)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(path.join(root, relFile), dst)
    }

    Object.assign(process.env, {
      AEXUS_BOT_HOME: home,
      AEXUS_BOT_PACKAGE_ROOT: resources,
      AEXUS_BOT_BUILTIN_PLUGINS: plugins,
      AEXUS_BOT_PLUGIN_DIRS: '',
    })

    await build({
      entryPoints: [path.join(root, 'src/main/api-documents.ts')],
      outfile: entry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      logLevel: 'silent',
    })

    const { readApiDocument } = createRequire(import.meta.url)(entry)
    const chatsDoc = readApiDocument('core/chats')
    assert.equal(chatsDoc.document, 'core/chats')

    for (const requiredCmd of [
      'chats.skill-list',
      'chats.skill-get',
      'chats.skill-save',
      'chats.skill-delete',
      'chats.board-quick-send',
      'chats.provider-modes',
    ]) {
      const escaped = requiredCmd.replace('.', '[.\\s]')
      assert.match(
        chatsDoc.markdown,
        new RegExp(escaped),
        `Expected core/chats (docs/CHATS_API.md) to document ${requiredCmd}`,
      )
    }
    console.log('PASS Test 3 (R3-BLD-07): core/chats documents @Skills CRUD, board-quick-send, and provider-modes')
  } finally {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k]
      else process.env[k] = prevEnv[k]
    }
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Test 4 (`R3-BLD-07` Live Core CLI Parity): Secretary `api docs core/chats`
// ---------------------------------------------------------------------------
{
  const { fixtureCore } = await import('./fixtures/headless-core.mjs')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r3-03-core-'))
  let f
  try {
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'))
    const entry = path.join(temp, 'daemon.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/daemon.ts')],
      outfile: entry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })
    f = await fixtureCore({ AEXUS_BOT_CHATS_DISABLE_NATIVE: '1' }, entry)
    const secretary = await f.create('SecDocsCheck', undefined, 'secretary')
    const secToken = await f.token(secretary.id)
    const secDocs = await f.call(secToken, 'api', 'docs', 'core/chats')
    assert.match(secDocs.markdown, /chats[.\s]skill-save/)
    assert.match(secDocs.markdown, /chats[.\s]board-quick-send/)
    assert.match(secDocs.markdown, /chats[.\s]provider-modes/)
    assert.match(secDocs.markdown, /chats[.\s]skill-list/)
    assert.match(secDocs.markdown, /chats[.\s]skill-get/)
    assert.match(secDocs.markdown, /chats[.\s]skill-delete/)
    console.log('PASS Test 4 (R3-BLD-07 Live CLI): Secretary `agents api docs core/chats` exposes full @Skills & board-quick-send reference')
  } finally {
    await f?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
