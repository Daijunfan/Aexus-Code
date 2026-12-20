import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const EXPECTED_APP_VIEW_IDS = ['chats', 'messages', 'news']

export const EXPECTED_PROVIDERS = [
  'gemini',
  'chatgpt',
  'claude_code',
  'grok',
  'deepseek',
  'doubao',
  'qwen',
  'claude',
  'kimi',
  'fixture',
]

export const EXPECTED_SLASH_COMMANDS = [
  '/new',
  '/model',
  '/think',
  '/search',
  '/research',
  '/image',
  '/canvas',
  '/temp',
  '/upload',
  '/history',
  '/sync',
  '/translate',
  '/code',
  '/summarize',
  '/clear',
]

export const EXPECTED_MIME_MAPPINGS = [
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.json', 'application/json'],
  ['.csv', 'text/csv'],
  ['.js', 'text/javascript'],
  ['.ts', 'text/typescript'],
  ['.py', 'text/x-python'],
  ['.swift', 'text/x-swift'],
  ['.html', 'text/html'],
  ['.css', 'text/css'],
  ['.xml', 'application/xml'],
  ['.zip', 'application/zip'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.bin', 'application/octet-stream'],
]

export function assertCharacterInvariant(characters, label = 'ChatCharacter 1:1 invariant') {
  assert.ok(Array.isArray(characters), `${label}: expected array`)
  const ids = new Set()
  const urls = new Set()
  for (const ch of characters) {
    assert.ok(ch && typeof ch === 'object', `${label}: character must be an object`)
    assert.ok(typeof ch.id === 'string' && ch.id.length > 0, `${label}: missing id`)
    assert.ok(!ids.has(ch.id), `${label}: duplicate character id ${ch.id}`)
    ids.add(ch.id)
    assert.ok(typeof ch.providerId === 'string' && ch.providerId.length > 0, `${label}: missing providerId`)
    assert.ok(Array.isArray(ch.tools), `${label}: tools must be array for ${ch.id}`)
    assert.ok(Array.isArray(ch.rounds), `${label}: rounds must be array for ${ch.id}`)
    assert.equal('memberIds' in ch, false, `${label}: ChatCharacter must not have group memberIds`)
    assert.equal('members' in ch, false, `${label}: ChatCharacter must not have group members`)
    if (ch.sessionUrl !== null && ch.sessionUrl !== undefined) {
      assert.equal(typeof ch.sessionUrl, 'string', `${label}: sessionUrl must be string or null`)
      assert.ok(!urls.has(ch.sessionUrl), `${label}: shared sessionUrl detected: ${ch.sessionUrl}`)
      urls.add(ch.sessionUrl)
    }
  }
}

export function assertForkIsolation(source, clone, { expectedRoundCount } = {}) {
  assert.ok(source && clone, 'assertForkIsolation: both source and clone are required')
  assert.notEqual(clone.id, source.id, 'Forked character must have a new unique id')
  assert.equal(clone.providerId, source.providerId, 'Forked character must keep source providerId')
  assert.equal(clone.forkedFromId, source.id, 'Forked character must record forkedFromId')
  assert.ok(Array.isArray(clone.rounds), 'Forked character must have rounds array')
  if (expectedRoundCount !== undefined) {
    assert.equal(clone.rounds.length, expectedRoundCount, `Expected ${expectedRoundCount} forked rounds`)
  }
  if (source.sessionUrl && clone.sessionUrl) {
    assert.notEqual(clone.sessionUrl, source.sessionUrl, 'Forked character must never share source sessionUrl')
  }
}

export async function assertNoGroupChatInChats(page, apiCommands = []) {
  const chatsGroupCmds = apiCommands.filter(
    (c) => typeof c?.name === 'string' && /^chats\.group/i.test(c.name),
  )
  assert.deepEqual(chatsGroupCmds, [], `Chats domain must NOT expose group chat commands: ${JSON.stringify(chatsGroupCmds)}`)

  if (page) {
    const groupControls = await page.evaluate(() => {
      const root = document.querySelector('.chats-view, [data-view="chats"], main')
      if (!root) return []
      const hits = []
      for (const el of root.querySelectorAll('button, [role="button"], [data-action]')) {
        const text = (el.getAttribute('aria-label') || el.textContent || '').trim()
        if (/^(New group|Create group|新建群聊|创建群聊|群聊)$/i.test(text) || el.dataset.action === 'new-group') {
          hits.push(text || el.outerHTML.slice(0, 80))
        }
      }
      return hits
    })
    assert.deepEqual(groupControls, [], `Chats UI must NOT contain group chat creation controls: ${JSON.stringify(groupControls)}`)
  }
}

export async function assertHiddenElectron(app, label = 'Desktop BrowserWindow must stay hidden') {
  assert.ok(app, 'Electron app instance required')
  const hidden = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
  )
  assert.equal(hidden, true, label)
}

export async function assertZeroIframes(page, label = 'Must render zero <iframe> elements') {
  const count = await page.locator('iframe').count()
  assert.equal(count, 0, `${label} (found ${count})`)
}

export async function assertTopNavChatsLeftmost(page) {
  const buttons = await page.evaluate(() => {
    const nav = document.querySelector('.company-navigation')
    if (!nav) return null
    return [...nav.querySelectorAll('.app-view-button')].map((btn) => {
      const r = btn.getBoundingClientRect()
      return {
        viewId: btn.dataset.viewId || '',
        modKey: btn.dataset.modKey || '',
        text: (btn.textContent || '').replace(/\s+/g, ' ').trim(),
        x: r.left,
        width: r.width,
      }
    })
  })
  assert.ok(buttons && buttons.length >= 3, `Expected top navigation buttons, got ${JSON.stringify(buttons)}`)
  assert.deepEqual(
    buttons.map((b) => b.viewId),
    EXPECTED_APP_VIEW_IDS,
    `Top nav views must be ${JSON.stringify(EXPECTED_APP_VIEW_IDS)}`,
  )
  assert.ok(
    buttons[0].x < buttons[1].x && buttons[1].x < buttons[2].x,
    `Chats button must be leftmost in top nav: ${JSON.stringify(buttons)}`,
  )
  const libCount = await page.locator('.company-navigation .library-view-trigger, .company-navigation [data-view-id="library"]').count()
  assert.equal(libCount, 0, 'Library button must be removed from top navigation bar')
}

export async function assertNoDotGrokInBots(page) {
  const sidebar = page.locator('.message-sidebar')
  await sidebar.waitFor({ state: 'visible', timeout: 5_000 })
  const leaks = await sidebar.evaluate((el) => {
    const nativeCount = el.querySelectorAll('.message-native-contact, [data-native-id]').length
    const textHits = []
    for (const row of el.querySelectorAll('.message-contact, [role="listitem"]')) {
      const t = (row.textContent || '').trim()
      if (/\b(Primary Dot|Second Dot|Native review group|Researcher|Editor)\b/i.test(t) || row.querySelector('[data-bot-provider]')) {
        textHits.push(t.slice(0, 60))
      }
    }
    return { nativeCount, textHits }
  })
  assert.equal(leaks.nativeCount, 0, `Bots sidebar must contain zero native Dot/Grok rows (found ${leaks.nativeCount})`)
  assert.deepEqual(leaks.textHits, [], `Bots sidebar leaked Dot/Grok rows: ${JSON.stringify(leaks.textHits)}`)
}

function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath)
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved)
  }
  const parent = path.dirname(resolved)
  if (parent && parent !== resolved && fs.existsSync(parent)) {
    return path.join(fs.realpathSync(parent), path.basename(resolved))
  }
  return resolved
}

function isWithinDirectory(candidatePath, parentDir) {
  const rel = path.relative(parentDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function assertHarnessHomeIsolated(harnessHome) {
  if (!harnessHome) return
  const home = os.homedir()
  const realUserRoots = [path.join(home, '.aexus-bot'), path.join(home, 'AgentsCompany')]
  const resolvedHome = path.resolve(harnessHome)
  const canonicalHome = resolveCanonicalPath(harnessHome)

  for (const userRoot of realUserRoots) {
    const resolvedRoot = path.resolve(userRoot)
    const canonicalRoot = resolveCanonicalPath(userRoot)
    assert.equal(
      resolvedHome === resolvedRoot || isWithinDirectory(resolvedHome, resolvedRoot),
      false,
      `harnessHome ${harnessHome} must never resolve to real user directory ${userRoot}`,
    )
    assert.equal(
      canonicalHome === canonicalRoot || isWithinDirectory(canonicalHome, canonicalRoot),
      false,
      `harnessHome ${harnessHome} must never resolve to real user directory ${userRoot}`,
    )
  }

  const rawTmp = path.resolve(os.tmpdir())
  const canonicalTmp = fs.realpathSync(os.tmpdir())
  assert.ok(
    isWithinDirectory(resolvedHome, rawTmp) ||
      isWithinDirectory(resolvedHome, canonicalTmp) ||
      isWithinDirectory(canonicalHome, canonicalTmp),
    `harnessHome ${harnessHome} must reside inside os.tmpdir() (${canonicalTmp})`,
  )
}

function statFileOrNull(filePath) {
  if (!fs.existsSync(filePath)) return { path: filePath, exists: false, mtimeMs: null, size: null }
  const st = fs.statSync(filePath)
  return { path: filePath, exists: true, mtimeMs: st.mtimeMs, size: st.size }
}

function snapshotChatsWebDir(dirPath) {
  if (!fs.existsSync(dirPath)) return { path: dirPath, exists: false, mtimeMs: null, entries: null }
  const st = fs.statSync(dirPath)
  const entries = fs.readdirSync(dirPath).sort()
  return { path: dirPath, exists: true, mtimeMs: st.mtimeMs, entries }
}

export function snapshotRealUserState(harnessHome = null) {
  if (harnessHome) assertHarnessHomeIsolated(harnessHome)
  const home = os.homedir()
  const targets = [path.join(home, '.aexus-bot'), path.join(home, 'AgentsCompany')]
  const roots = targets.map((dirPath) => ({
    path: dirPath,
    exists: fs.existsSync(dirPath),
    files: [
      statFileOrNull(path.join(dirPath, 'sessions.json')),
      statFileOrNull(path.join(dirPath, 'schedules.json')),
    ],
    chatsWeb: snapshotChatsWebDir(path.join(dirPath, 'chats-web')),
  }))
  return { harnessHome, roots }
}

export function assertRealUserStateUntouched(before, harnessHome = null) {
  const effectiveHome = harnessHome ?? before?.harnessHome ?? null
  if (effectiveHome) assertHarnessHomeIsolated(effectiveHome)
  const roots = Array.isArray(before) ? before : before?.roots || []
  for (const root of roots) {
    if (!root.exists) {
      assert.equal(fs.existsSync(root.path), false, `Test created real user directory ${root.path}`)
      continue
    }
    for (const fileSnap of root.files || []) {
      const now = statFileOrNull(fileSnap.path)
      if (!fileSnap.exists) {
        assert.equal(now.exists, false, `Test created real user state file ${fileSnap.path}`)
      } else {
        assert.equal(now.exists, true, `Test deleted real user state file ${fileSnap.path}`)
        assert.equal(now.mtimeMs, fileSnap.mtimeMs, `Test modified real user state file ${fileSnap.path}`)
        assert.equal(now.size, fileSnap.size, `Test resized real user state file ${fileSnap.path}`)
      }
    }
    if (root.chatsWeb) {
      const nowChatsWeb = snapshotChatsWebDir(root.chatsWeb.path)
      if (!root.chatsWeb.exists) {
        assert.equal(nowChatsWeb.exists, false, `Test created real user chats-web directory ${root.chatsWeb.path}`)
      } else {
        assert.equal(nowChatsWeb.exists, true, `Test deleted real user chats-web directory ${root.chatsWeb.path}`)
        assert.deepEqual(nowChatsWeb.entries, root.chatsWeb.entries, `Test modified entries in ${root.chatsWeb.path}`)
        assert.equal(nowChatsWeb.mtimeMs, root.chatsWeb.mtimeMs, `Test modified ${root.chatsWeb.path}`)
      }
    }
  }
}
