import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-chats-sync-'))
const require = createRequire(import.meta.url)

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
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

  const {
    discoverChromeProfile,
    syncChromeProfile,
    stageAttachment,
    resolveStagedAttachment,
  } = require(bundle)

  // 1. Explicit target email discovery
  const chromeDir1 = path.join(temp, 'chrome-explicit')
  await fs.mkdir(chromeDir1, { recursive: true })
  await fs.writeFile(
    path.join(chromeDir1, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Person 1', user_name: 'other@example.com' },
          'Profile 2': { name: 'Tester', user_name: 'tester@example.com' },
        },
      },
    }),
  )
  const explicitRes = await discoverChromeProfile(chromeDir1, 'tester@example.com')
  assert.equal(explicitRes.profileDir, 'Profile 2')
  assert.equal(explicitRes.foundExactMatch, true)
  assert.equal(explicitRes.matchedEmail, 'tester@example.com')
  assert.equal(explicitRes.profiles.length, 2)
  console.log('PASS discoverChromeProfile locates explicit target email profile')

  // 2. Empty email auto-discovery (no hardcoded personal email!)
  const autoRes1 = await discoverChromeProfile(chromeDir1, '')
  assert.equal(autoRes1.profileDir, 'Default')
  assert.equal(autoRes1.matchedEmail, 'other@example.com')

  const chromeDir2 = path.join(temp, 'chrome-auto')
  await fs.mkdir(chromeDir2, { recursive: true })
  await fs.writeFile(
    path.join(chromeDir2, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Guest' },
          'Profile 3': { name: 'Work', user_name: 'work@example.org' },
        },
      },
    }),
  )
  const autoRes2 = await discoverChromeProfile(chromeDir2, '')
  assert.equal(autoRes2.profileDir, 'Profile 3')
  assert.equal(autoRes2.matchedEmail, 'work@example.org')
  console.log('PASS discoverChromeProfile auto-discovers signed-in profile when targetEmail is unset')

  // 3. syncChromeProfile skips Cache & LOCK
  const srcRoot = path.join(temp, 'ChromeSrc')
  const dstRoot = path.join(temp, 'RelayDst')
  const srcProf = path.join(srcRoot, 'Profile 1')
  await fs.mkdir(path.join(srcProf, 'Local Storage', 'leveldb'), { recursive: true })
  await fs.mkdir(path.join(srcProf, 'Cache'), { recursive: true })
  await fs.mkdir(path.join(srcProf, 'Network'), { recursive: true })

  await fs.writeFile(
    path.join(srcRoot, 'Local State'),
    JSON.stringify({
      profile: { info_cache: { 'Profile 1': { user_name: 'sync@example.com' } } },
    }),
  )
  await fs.writeFile(path.join(srcProf, 'Preferences'), '{"profile":{"name":"Sync"}}')
  await fs.writeFile(path.join(srcProf, 'Cookies'), 'mock-cookie-bytes')
  await fs.writeFile(path.join(srcProf, 'Network', 'Cookies'), 'mock-net-cookie')
  await fs.writeFile(path.join(srcProf, 'Local Storage', 'leveldb', '000001.ldb'), 'ls')
  await fs.writeFile(path.join(srcProf, 'Local Storage', 'leveldb', 'LOCK'), 'lock')
  await fs.writeFile(path.join(srcProf, 'Cache', 'big.bin'), 'should-skip')

  const syncRes = await syncChromeProfile({
    chromeUserDataDir: srcRoot,
    relayProfileDir: dstRoot,
    accountEmail: 'sync@example.com',
  })
  assert.equal(syncRes.profileDir, 'Profile 1')
  assert.equal(await fs.readFile(path.join(dstRoot, 'Profile 1', 'Preferences'), 'utf8'), '{"profile":{"name":"Sync"}}')
  assert.equal(await fs.readFile(path.join(dstRoot, 'Profile 1', 'Cookies'), 'utf8'), 'mock-cookie-bytes')
  assert.equal(await fs.readFile(path.join(dstRoot, 'Profile 1', 'Local Storage', 'leveldb', '000001.ldb'), 'utf8'), 'ls')
  await assert.rejects(() => fs.stat(path.join(dstRoot, 'Profile 1', 'Cache')))
  await assert.rejects(() => fs.stat(path.join(dstRoot, 'Profile 1', 'Local Storage', 'leveldb', 'LOCK')))
  console.log('PASS syncChromeProfile copies auth state while skipping Cache and LOCK files')

  // 4. Attachment staging & path-traversal protection
  const attachDir = path.join(temp, 'attachments')
  const staged = stageAttachment(
    {
      name: '../../evil:pic?.png',
      dataBase64: Buffer.from('PNG_BYTES').toString('base64'),
    },
    attachDir,
  )
  assert.equal(staged.isImage, true)
  assert.equal(staged.mimeType, 'image/png')
  assert.equal(staged.name, 'evil_pic_.png')
  assert.ok(staged.path.startsWith(fsSync.realpathSync(attachDir) + path.sep))
  const resolved = resolveStagedAttachment(staged.storedName, attachDir)
  assert.equal(resolved.fullPath, staged.path)
  const resolvedById = resolveStagedAttachment(staged.id, attachDir)
  assert.equal(resolvedById.fullPath, staged.path)
  const resolvedByPath = resolveStagedAttachment(staged.path, attachDir)
  assert.equal(resolvedByPath.fullPath, staged.path)

  // Backslash directory traversal in filename must strip directory prefixes cleanly
  const stagedWin = stageAttachment(
    {
      name: '..\\..\\evil.txt',
      dataBase64: Buffer.from('win-safe').toString('base64'),
    },
    attachDir,
  )
  assert.equal(stagedWin.name, 'evil.txt')
  assert.ok(stagedWin.storedName.endsWith('-evil.txt'))

  // Legitimate filename containing '..' (e.g. report..v2.txt) must round-trip by id, storedName, and path
  const stagedDoubleDot = stageAttachment(
    {
      name: 'report..v2.txt',
      dataBase64: `data:text/plain;base64,${Buffer.from('double-dot-ok').toString('base64')}`,
    },
    attachDir,
  )
  assert.equal(stagedDoubleDot.name, 'report..v2.txt')
  assert.equal(resolveStagedAttachment(stagedDoubleDot.storedName, attachDir).fullPath, stagedDoubleDot.path)
  assert.equal(resolveStagedAttachment(stagedDoubleDot.id, attachDir).fullPath, stagedDoubleDot.path)
  assert.equal(resolveStagedAttachment(stagedDoubleDot.path, attachDir).fullPath, stagedDoubleDot.path)

  // Strict base64 validation
  assert.throws(() => stageAttachment({ name: 'empty.txt', dataBase64: '' }, attachDir))
  assert.throws(() => stageAttachment({ name: 'bad.txt', dataBase64: '!!!not-base64!!!' }, attachDir), /base64/i)
  assert.throws(() => stageAttachment({ name: 'badpad.txt', dataBase64: '====' }, attachDir), /base64/i)
  assert.throws(() => stageAttachment({ name: 'baduri.txt', dataBase64: 'data:text/plain,hello' }, attachDir), /dataBase64/i)

  // Traversal & symlink guards
  assert.throws(() => resolveStagedAttachment('../etc/passwd', attachDir), /escapes/)
  assert.throws(() => resolveStagedAttachment('..\\etc\\passwd', attachDir), /escapes/)
  assert.throws(() => resolveStagedAttachment('..', attachDir), /escapes/)
  assert.throws(() => resolveStagedAttachment('/etc/passwd', attachDir), /escapes/)
  assert.throws(() => resolveStagedAttachment(staged.path, attachDir, { allowAbsolute: false }), /escapes/)
  console.log('PASS attachment staging validates base64, resolves id/storedName/path, handles .. filenames, and blocks traversal')
} finally {
  fsSync.rmSync(temp, { recursive: true, force: true })
}
