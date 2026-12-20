import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-chats-adapters-'))
const require = createRequire(import.meta.url)

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
  const bundle = path.join(temp, 'chats.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/chats/index.ts')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const chats = require(bundle)

  // 1. cleanExtractedText
  const raw = 'Hello world\nCopy code\nconst x = 1;\nCopied!\nGood response\nBad response\nDone.'
  assert.equal(chats.cleanExtractedText(raw), 'Hello world\nconst x = 1;\nDone.')
  assert.equal(chats.cleanExtractedText('Summary [post:15] [web:3]'), 'Summary')
  console.log('PASS cleanExtractedText strips UI chrome and citation tags cleanly')

  // 2. computeDelta
  assert.equal(chats.computeDelta('', 'Hello'), 'Hello')
  assert.equal(chats.computeDelta('Hello', 'Hello world'), ' world')
  assert.equal(chats.computeDelta('Hello world', 'Hello world'), '')
  assert.equal(chats.computeDelta('Hello wrld', 'Hello world!'), 'orld!')
  console.log('PASS computeDelta extracts incremental suffix cleanly')

  // 3. isChallengePage
  assert.equal(chats.isChallengePage({ title: 'Just a moment...', bodyText: 'Checking your browser' }), true)
  assert.equal(chats.isChallengePage({ hasTurnstile: true }), true)
  assert.equal(chats.isChallengePage({ title: 'Google Gemini', bodyText: 'Ask Gemini anything' }), false)
  console.log('PASS isChallengePage detects challenges without false positives')

  // 4. Retired providers stay out of the active adapter catalog.
  const expectedIds = ['gemini', 'chatgpt', 'claude_code', 'grok', 'deepseek', 'doubao', 'qwen', 'claude', 'kimi', 'fixture']
  const adapters = chats.getProviderAdapters()
  const actualIds = adapters.map((a) => a.id)
  for (const id of expectedIds) {
    assert.ok(actualIds.includes(id), `Missing provider adapter: ${id}`)
    assert.ok(chats.getProviderById(id), `getProviderById failed for ${id}`)
  }
  for (const id of ['perplexity', 'aistudio']) {
    assert.ok(!actualIds.includes(id))
    assert.equal(chats.getProviderById(id), null)
  }
  console.log(`PASS all ${expectedIds.length} Web AI adapters + fixture registered`)

  // 4b. validateProviderUrl origin validation
  const chatgptAdapter = chats.getProviderById('chatgpt')
  const claudeCodeAdapter = chats.getProviderById('claude_code')
  const qwenAdapter = chats.getProviderById('qwen')
  const fixtureAdapter = chats.getProviderById('fixture')
  assert.equal(chats.validateProviderUrl(chatgptAdapter, 'https://chatgpt.com/c/123'), 'https://chatgpt.com/c/123')
  assert.equal(chats.validateProviderUrl(chatgptAdapter, 'https://chat.openai.com/c/123'), 'https://chat.openai.com/c/123')
  assert.equal(chats.validateProviderUrl(claudeCodeAdapter, 'http://127.0.0.1:8766/?chat=abc'), 'http://127.0.0.1:8766/?chat=abc')
  assert.equal(chats.validateProviderUrl(claudeCodeAdapter, 'http://localhost:8766/'), 'http://localhost:8766/')
  assert.equal(chats.validateProviderUrl(qwenAdapter, 'https://tongyi.aliyun.com/qianwen/1'), 'https://tongyi.aliyun.com/qianwen/1')
  assert.equal(chats.validateProviderUrl(fixtureAdapter, 'http://127.0.0.1:8080/chat/1'), 'http://127.0.0.1:8080/chat/1')
  assert.throws(() => chats.validateProviderUrl(claudeCodeAdapter, 'http://127.0.0.1:9999/'), /Custom port is not allowed/)
  assert.throws(() => chats.validateProviderUrl(claudeCodeAdapter, 'http://127.0.0.1/'), /Custom port is not allowed/)
  assert.throws(() => chats.validateProviderUrl(claudeCodeAdapter, 'https://127.0.0.1:8766/'), /Custom port is not allowed/)
  assert.throws(() => chats.validateProviderUrl(claudeCodeAdapter, 'http://evil.example.com:8766/'), /Untrusted origin/)
  assert.throws(() => chats.validateProviderUrl(chatgptAdapter, 'https://evil.example.com/phish'), /Untrusted origin/)
  assert.throws(() => chats.validateProviderUrl(chatgptAdapter, 'https://claude.ai/chat/1'), /Untrusted origin/)
  assert.throws(() => chats.validateProviderUrl(chatgptAdapter, 'http://chatgpt.com/c/1'), /Untrusted URL scheme/)
  assert.throws(() => chats.validateProviderUrl(chatgptAdapter, 'javascript:alert(1)'), /Untrusted URL scheme/)
  console.log('PASS validateProviderUrl enforces https and provider-specific allowed origins')

  // 5. All 24 MIME entries (23 extensions + application/octet-stream fallback)
  const expectedExts = [
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg',
    '.pdf', '.txt', '.md', '.json', '.csv', '.js', '.ts',
    '.py', '.swift', '.html', '.css', '.xml', '.zip',
    '.doc', '.docx', '.xlsx', '.pptx',
  ]
  assert.equal(chats.guessMimeType('result.avif'), 'image/avif')
  assert.deepEqual(Object.keys(chats.MIME_MAP).sort(),expectedExts.slice().sort())
  for (const ext of expectedExts) {
    const mime = chats.guessMimeType(`sample${ext}`)
    assert.notEqual(mime, 'application/octet-stream', `Expected specific MIME for ${ext}`)
  }
  assert.equal(chats.guessMimeType('sample.unknownbin'), 'application/octet-stream')
  console.log('PASS 24 MIME entries and octet-stream fallback verified')

  // 6. Config isolation & resolveExtensionDir (zero hardcoded Brain paths or personal emails)
  const prevHome = process.env.AEXUS_BOT_HOME
  const prevPort = process.env.AEXUS_BOT_CHATS_EXT_PORT
  const prevEmail = process.env.AEXUS_BOT_CHATS_CHROME_EMAIL
  const prevExtDir = process.env.AEXUS_BOT_CHATS_EXTENSION_DIR
  try {
    process.env.AEXUS_BOT_HOME = path.join(temp, 'home')
    process.env.AEXUS_BOT_CHATS_EXT_PORT = '0'
    delete process.env.AEXUS_BOT_CHATS_CHROME_EMAIL
    delete process.env.AEXUS_BOT_CHATS_EXTENSION_DIR

    const cfg = chats.getChatsConfig()
    assert.equal(cfg.port, 0)
    assert.equal(cfg.accountEmail, '')
    assert.ok(!cfg.extensionDir.includes('/Users/djf/develop/CS/Brain'))
    assert.ok(fs.existsSync(path.join(cfg.extensionDir, 'manifest.json')))
    assert.ok(cfg.chatsRootDir.startsWith(path.join(temp, 'home')))

    // Test process.resourcesPath resolution
    const fakeResources = path.join(temp, 'resources')
    fs.mkdirSync(path.join(fakeResources, 'chrome-extension'), { recursive: true })
    fs.writeFileSync(path.join(fakeResources, 'chrome-extension', 'manifest.json'), '{}')
    const prevResourcesPath = process.resourcesPath
    Object.defineProperty(process, 'resourcesPath', { value: fakeResources, configurable: true })
    try {
      assert.equal(chats.resolveExtensionDir(), path.join(fakeResources, 'chrome-extension'))
    } finally {
      Object.defineProperty(process, 'resourcesPath', { value: prevResourcesPath, configurable: true })
    }
    console.log('PASS config uses APP_HOME, supports port=0, no hardcoded personal email or Brain paths')
  } finally {
    if (prevHome === undefined) delete process.env.AEXUS_BOT_HOME
    else process.env.AEXUS_BOT_HOME = prevHome
    if (prevPort === undefined) delete process.env.AEXUS_BOT_CHATS_EXT_PORT
    else process.env.AEXUS_BOT_CHATS_EXT_PORT = prevPort
    if (prevEmail === undefined) delete process.env.AEXUS_BOT_CHATS_CHROME_EMAIL
    else process.env.AEXUS_BOT_CHATS_CHROME_EMAIL = prevEmail
    if (prevExtDir === undefined) delete process.env.AEXUS_BOT_CHATS_EXTENSION_DIR
    else process.env.AEXUS_BOT_CHATS_EXTENSION_DIR = prevExtDir
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
