import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-gemini-submit-'))
const outFile = path.join(tmp, 'gemini-driver.cjs')

try {
  await esbuild({
    entryPoints: [path.join(root, 'src/main/chats/native/gemini-driver.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    logLevel: 'silent',
  })

  const { GeminiNativeDriver } = await import(outFile)
  const driver = new GeminiNativeDriver()

  const runScenario = async ({ name, syntheticSucceeds, clickInViewTriggersStart, enterTriggersStart }) => {
    const calls = { replaceText: [], clickInView: [], pressKey: [] }
    let submitted = false
    let pollTicks = 0
    const host = {
      isAvailable: () => true,
      getPartitionName: () => 'persist:chats-gemini',
      async ensureView() {
        return { key: 'v1', url: 'https://gemini.google.com/app' }
      },
      async getAuthStatus() {
        return { providerId: 'gemini', authenticated: true, state: 'ready', checkedAt: new Date().toISOString() }
      },
      async destroyView() {},
      async replaceFocusedTextInView(_key, text, selector) {
        calls.replaceText.push({ text, selector })
      },
      async clickInView(_key, selector) {
        calls.clickInView.push(selector)
        if (clickInViewTriggersStart) submitted = true
        return true
      },
      async pressKeyInView(_key, keyName, selector) {
        calls.pressKey.push({ keyName, selector })
        if (enterTriggersStart) submitted = true
      },
      async installNetworkTap() {
        return () => {}
      },
      async executeInView(_key, script) {
        if (script.includes('const wantTask =')) {
          return {
            ok: true,
            needsNativeInsert: true,
            beforeCount: 0,
            beforeUserCount: 0,
            taskModeActive: false,
            url: 'https://gemini.google.com/app',
          }
        }
        if (script.includes('needsTrustedClick')) {
          if (syntheticSucceeds) {
            submitted = true
            return { ok: true, url: 'https://gemini.google.com/app/conv-1' }
          }
          return {
            ok: false,
            needsTrustedClick: true,
            matchedSendSelector: 'button[aria-label="Send prompt"]',
            needsTrustedEnter: true,
            error: 'Gemini send button did not trigger submission.',
          }
        }
        if (script.includes('const started =')) {
          return { started: submitted }
        }
        if (script.includes('planReady: Boolean(planBtn)')) {
          pollTicks += 1
          return {
            count: 1,
            userCount: 1,
            text: `Gemini reply for ${name}`,
            thinking: '',
            generating: pollTicks < 2,
            imageGenerating: false,
            planReady: false,
            url: 'https://gemini.google.com/app/conv-1',
            citations: [],
            tools: [],
          }
        }
        return null
      },
    }

    const ac = new AbortController()
    let finalText = ''
    const result = await driver.sendPrompt(
      host,
      {
        characterId: `char-${name}`,
        prompt: 'Hello, everyone.',
        attachments: [],
        tools: [],
        connectors: [],
        sessionUrl: 'https://gemini.google.com/app',
        signal: ac.signal,
      },
      {
        onChunk(_delta, full) {
          finalText = full || finalText
        },
        onThinking() {},
        onStatus() {},
        onTools() {},
        onCitations() {},
        onResearchState() {},
        onImageGen() {},
      },
    )
    return { calls, finalText: result?.text || finalText }
  }

  // Scenario 1: Synthetic JS click ignored by Angular in background WebContentsView -> recovered by trusted clickInView!
  const s1 = await runScenario({
    name: 'trusted-click-recovery',
    syntheticSucceeds: false,
    clickInViewTriggersStart: true,
    enterTriggersStart: false,
  })
  assert.equal(s1.calls.clickInView.length, 1, 'Expected trusted clickInView fallback to be called once')
  assert.equal(s1.calls.clickInView[0], 'button[aria-label="Send prompt"]')
  assert.equal(s1.calls.pressKey.length, 0, 'Must not press Enter after trusted clickInView already started submission')
  assert.match(s1.finalText, /trusted-click-recovery/)
  console.log('PASS Scenario 1: Gemini recovers from ignored synthetic click via trusted CDP clickInView')

  // Scenario 2: Both synthetic click AND clickInView fail -> recovered by trusted Enter (pressKeyInView)!
  const s2 = await runScenario({
    name: 'trusted-enter-recovery',
    syntheticSucceeds: false,
    clickInViewTriggersStart: false,
    enterTriggersStart: true,
  })
  assert.equal(s2.calls.clickInView.length, 1)
  assert.equal(s2.calls.pressKey.length, 1)
  assert.equal(s2.calls.pressKey[0].keyName, 'Enter')
  assert.match(s2.finalText, /trusted-enter-recovery/)
  console.log('PASS Scenario 2: Gemini falls back to trusted CDP Enter when clickInView does not start submission')

  console.log('ALL 2 CHECKS PASSED in test/chats-gemini-trusted-submit-test.mjs')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
