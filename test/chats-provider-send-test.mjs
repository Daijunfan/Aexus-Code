import assert from 'node:assert/strict'
import {
  MIN_VENDOR_SEND_GAP_MS,
  VENDOR_SEND_BASE_MS,
  VENDOR_SEND_JITTER_MS,
  _resetVendorSendRateLimiterForTest,
  acquireVendorSendSlot,
  canonicalSendVendor,
  getVendorSendMetrics,
  sampleVendorSendGapMs,
  withProviderSend,
} from '../src/main/bot-bridge/provider-send.ts'

_resetVendorSendRateLimiterForTest()

// 1. Verify hard floor & jitter distribution: 510ms ± 10ms = [500ms, 520ms]
assert.equal(MIN_VENDOR_SEND_GAP_MS, 500)
assert.equal(VENDOR_SEND_JITTER_MS, 10)
assert.equal(VENDOR_SEND_BASE_MS, 510)
const samples = Array.from({ length: 500 }, () => sampleVendorSendGapMs())
const minSample = Math.min(...samples)
const maxSample = Math.max(...samples)
const uniqueSamples = new Set(samples).size
assert.ok(minSample >= 500, `Hard floor violated: min=${minSample}ms`)
assert.ok(maxSample <= 520, `Jitter ceiling exceeded: max=${maxSample}ms`)
assert.ok(uniqueSamples >= 15, `Expected real ±10ms jitter spread, got only ${uniqueSamples} distinct values`)
console.log(`PASS jitter distribution: min=${minSample}ms max=${maxSample}ms unique=${uniqueSamples}/21`)

// 2. Verify canonical vendor aliasing protects shared LLM accounts
assert.equal(canonicalSendVendor('chatgpt'), 'openai')
assert.equal(canonicalSendVendor('dots'), 'openai')
assert.equal(canonicalSendVendor('gemini'), 'google')
assert.equal(canonicalSendVendor('aistudio'), 'google')
assert.equal(canonicalSendVendor('grok'), 'xai')
assert.equal(canonicalSendVendor('grokbot'), 'xai')
assert.equal(canonicalSendVendor('claude'), 'anthropic')
assert.equal(canonicalSendVendor('claude_code'), 'anthropic')
assert.equal(canonicalSendVendor('doubao'), 'doubao')
assert.equal(canonicalSendVendor('qwen'), 'qwen')
assert.equal(canonicalSendVendor('deepseek'), 'deepseek')
assert.equal(canonicalSendVendor('kimi'), 'kimi')

// 3. Cross-vendor broadcast: 7 DIFFERENT LLM vendors acquire slots immediately in parallel (< 150ms total)
const tCross0 = performance.now()
const crossVendors = ['chatgpt', 'gemini', 'grok', 'doubao', 'qwen', 'deepseek', 'kimi']
const crossReceipts = await Promise.all(crossVendors.map((v) => acquireVendorSendSlot(v)))
const crossElapsed = performance.now() - tCross0
assert.equal(crossReceipts.length, 7)
assert.ok(crossElapsed < 150, `Cross-vendor broadcast should run in parallel, took ${crossElapsed.toFixed(1)}ms`)
console.log(`PASS cross-vendor 7-AI parallel broadcast launched in ${crossElapsed.toFixed(1)}ms`)

// 4. Same-vendor rapid broadcast (4 concurrent OpenAI sends: ChatGPT + Dot + ChatGPT + skipGap bypass attempt)
_resetVendorSendRateLimiterForTest()
const openaiStamps = []
await Promise.all([
  acquireVendorSendSlot('chatgpt').then((r) => openaiStamps.push(['chatgpt-1', r.dispatchedAt, r.actualGapMs])),
  acquireVendorSendSlot('dots').then((r) => openaiStamps.push(['dots-2', r.dispatchedAt, r.actualGapMs])),
  acquireVendorSendSlot('chatgpt').then((r) => openaiStamps.push(['chatgpt-3', r.dispatchedAt, r.actualGapMs])),
  withProviderSend('chatgpt', async () => {
    openaiStamps.push(['chatgpt-skipGap-attempt', performance.now(), null])
  }, undefined, { skipGap: true }),
])
openaiStamps.sort((a, b) => a[1] - b[1])
for (let i = 1; i < openaiStamps.length; i += 1) {
  const gap = openaiStamps[i][1] - openaiStamps[i - 1][1]
  assert.ok(gap >= 500, `OpenAI same-vendor gap #${i} (${openaiStamps[i - 1][0]} -> ${openaiStamps[i][0]}) was ${gap.toFixed(2)}ms < 500ms!`)
  assert.ok(gap <= 620, `OpenAI same-vendor gap #${i} unexpectedly slow: ${gap.toFixed(2)}ms`)
}
console.log(`PASS OpenAI (ChatGPT + Dot + skipGap-locked) gaps: ${openaiStamps.slice(1).map((s, i) => (s[1] - openaiStamps[i][1]).toFixed(1) + 'ms').join(', ')}`)

// 5. Same-vendor aliases (Grok + GrokBot, Claude + ClaudeCode, Gemini + AIStudio, Doubao x2, Qwen x2)
_resetVendorSendRateLimiterForTest()
const aliasPairs = [
  ['grok', 'grokbot'],
  ['claude', 'claude_code'],
  ['gemini', 'aistudio'],
  ['doubao', 'doubao'],
  ['qwen', 'qwen'],
]
await Promise.all(
  aliasPairs.map(async ([a, b]) => {
    const r1 = await acquireVendorSendSlot(a)
    const r2 = await acquireVendorSendSlot(b)
    const gap = r2.dispatchedAt - r1.dispatchedAt
    assert.ok(gap >= 500, `Alias pair ${a}->${b} gap was ${gap.toFixed(2)}ms < 500ms!`)
    assert.ok(r2.targetGapMs >= 500 && r2.targetGapMs <= 520, `Expected targetGapMs in [500, 520], got ${r2.targetGapMs}`)
  }),
)
console.log('PASS all vendor alias pairs (Grok/GrokBot, Claude/ClaudeCode, Gemini/AIStudio, Doubao, Qwen) strictly >= 500ms')

// 6. Queued abort must reject with AbortError without deadlocking subsequent queued entries!
_resetVendorSendRateLimiterForTest()
let releaseHeld
const held = new Promise((resolve) => { releaseHeld = resolve })
const calls = []
const first = withProviderSend('gemini', async () => {
  await held
  calls.push(['gemini-1', performance.now()])
  throw new Error('simulated failure')
})
const abortedCtrl = new AbortController()
const abortedSlot = withProviderSend('aistudio', async () => {
  calls.push(['aborted', performance.now()])
}, abortedCtrl.signal)
const third = withProviderSend('aistudio', async () => {
  calls.push(['aistudio-3', performance.now()])
})
abortedCtrl.abort()
await assert.rejects(abortedSlot, { name: 'AbortError' })
releaseHeld()
await assert.rejects(first, /simulated failure/)
await third
assert.equal(calls.length, 2)
assert.deepEqual(calls.map(([k]) => k), ['gemini-1', 'aistudio-3'])
assert.ok(calls[1][1] - calls[0][1] >= 500, `Post-abort queued entry gap was ${(calls[1][1] - calls[0][1]).toFixed(2)}ms < 500ms`)

// 7. Diagnostics telemetry reports policy & recorded gaps
const metrics = getVendorSendMetrics('gemini')
assert.equal(metrics.minGapMs, 500)
assert.equal(metrics.baseGapMs, 510)
assert.equal(metrics.jitterMs, 10)
assert.ok(metrics.vendors.google.recent.length >= 2)
console.log('PASS abort safety, failure isolation, and telemetry verified!')

// Cancelling the last waiter must not detach the still-active submitter.
{
const cancelled = new AbortController()
let release, started
const entered = new Promise(resolve => { started = resolve })
const held = new Promise(resolve => { release = resolve })
const first = withProviderSend('chatgpt', async () => { started(); await held })
await entered
const skipped = withProviderSend('dots', async () => assert.fail('cancelled send'), cancelled.signal)
cancelled.abort()
await assert.rejects(skipped, {name:'AbortError'})
const third = withProviderSend('dots', async () => performance.now())
await new Promise(resolve => setTimeout(resolve, 570))
const beforeRelease = performance.now()
release()
await first
const after = await third
assert.ok(after - beforeRelease >= MIN_VENDOR_SEND_GAP_MS)
console.log('PASS cancelled waiter preserves predecessor and gap', after - beforeRelease)
}
