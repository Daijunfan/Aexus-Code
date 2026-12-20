import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = process.cwd()
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-session-patch-sig-'))

try {
  const outFile = path.join(tmpDir, 'runtime-sig.cjs')
  const esbuild = require.resolve('esbuild', { paths: [root] })
  const { buildSync } = require(esbuild)
  buildSync({
    entryPoints: [path.join(root, 'src/main/runtime.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron', 'node-pty', 'better-sqlite3', 'playwright', 'playwright-core', 'sharp', 'keytar'],
    logLevel: 'silent',
  })

  const { sessionPatchSignature } = require(outFile)
  assert.equal(typeof sessionPatchSignature, 'function', 'sessionPatchSignature must be exported')

  const base = {
    id: 's_test_1',
    cardId: 'card_1',
    engine: 'claude',
    cwd: '/tmp/work',
    title: 'Test Neon',
    createdAt: 1,
    items: [],
    commands: [],
    models: [],
    model: 'gemini-4-neon',
    effort: 'xhigh',
    thinking: false,
    thinkingSupported: true,
    planMode: false,
    fastMode: false,
    permissionMode: 'bypassPermissions',
    busy: false,
    pendingMessages: [],
    approvals: [],
  }

  const sigEmpty = sessionPatchSignature(base)
  const sigSame = sessionPatchSignature({ ...base })
  assert.equal(sigEmpty, sigSame, 'Identical summaries must produce the exact same signature')

  // 1. Async models discovery arriving after session open MUST change signature so session:patch is emitted!
  const models = [
    { value: 'default', displayName: 'Default', description: 'Recommended' },
    { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon · Google Vertex AI', description: '1M context' },
    { value: 'deepseek-flash[1m]', displayName: 'DeepSeek Flash · Official', description: '1M context' },
  ]
  const sigWithModels = sessionPatchSignature({ ...base, models })
  assert.notEqual(sigWithModels, sigEmpty, 'Populating models asynchronously MUST change session:patch signature')

  // 2. Async commands discovery arriving MUST change signature
  const commands = [{ name: 'compact', description: 'Compact context', argumentHint: '' }]
  const sigWithCommands = sessionPatchSignature({ ...base, models, commands })
  assert.notEqual(sigWithCommands, sigWithModels, 'Populating commands asynchronously MUST change session:patch signature')

  // 3. Updating models content (e.g. effort levels discovered) MUST change signature
  const updatedModels = models.map((m) =>
    m.value === 'gemini-4-neon' ? { ...m, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] } : m,
  )
  const sigUpdatedModels = sessionPatchSignature({ ...base, models: updatedModels, commands })
  assert.notEqual(sigUpdatedModels, sigWithCommands, 'Updating model capabilities MUST change session:patch signature')

  // 4. Other async metadata fields (goal, remoteAdmin, fastModeState, claudeSessionId, usage) MUST change signature
  assert.notEqual(
    sessionPatchSignature({ ...base, models, goal: { condition: 'done', iterations: 1, set_at: 10, tokens_at_start: 0 } }),
    sigWithModels,
    'Goal update MUST change signature',
  )
  assert.notEqual(
    sessionPatchSignature({ ...base, models, remoteAdmin: true }),
    sigWithModels,
    'remoteAdmin update MUST change signature',
  )
  assert.notEqual(
    sessionPatchSignature({ ...base, models, fastModeState: 'cooldown', fastModeDisabledReason: 'rate' }),
    sigWithModels,
    'fastModeState update MUST change signature',
  )
  assert.notEqual(
    sessionPatchSignature({ ...base, models, claudeSessionId: 'uuid-1234' }),
    sigWithModels,
    'claudeSessionId resolution MUST change signature',
  )
  assert.notEqual(
    sessionPatchSignature({ ...base, models, usage: { total_cost_usd: 0.05 } }),
    sigWithModels,
    'usage update MUST change signature',
  )

  console.log('PASS: sessionPatchSignature detects async models, commands, goal, remoteAdmin, fastModeState, claudeSessionId, and usage changes.')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
