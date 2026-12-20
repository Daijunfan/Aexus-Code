/**
 * Real User Simulation Acceptance Test (Hidden Electron Desktop + Headless Web Chromium):
 * Flagship Board v3 Superpowers, Visual Ergonomics & Edge-Case Hardening
 *
 * Verifies end-to-end across Desktop & Web, Light & Dark, Normal & Narrow viewports:
 *  1. Zero-Friction Interactive Empty Launchpad:
 *     - Inline provider quick-spawn pills arm composer immediately (zero modal)
 *     - One-click "All Existing (N)" squad card populates Board immediately (zero modal)
 *  2. Reading Ergonomics, Docked Single-Turn Footer & Viewport Fit:
 *     - ALL 4 cards in 2x2 fit simultaneously above composer with heightSpread <= 2
 *     - Single-turn footer is docked OUTSIDE .chats-board-card-body (ZERO sliced/ghosted text, ZERO double bottom bar)
 *     - Long multi-paragraph answer starts at scrollTop === 0, shows inline "More" pill, and at max scroll
 *       the very last line is 100% unobstructed above the docked footer
 *     - Fastest responder gets subtle ⚡ tag + length + latency telemetry
 *  3. Per-Card Live Model Switcher (HARD ASSERT — zero <select>, lazy chats.models fetch):
 *     - Model button renders immediately on model-switchable cards without prior Web AI visit
 *     - Clicking lazily loads models, Escape closes menu cleanly, switching updates toast & pill (incl. Claude rawModel)
 *  4. Star Best Pick (★) + Crown Positioning:
 *     - Gold crown sits snugly beside card name (NOT pushed to far right) + Prompt Bar winner chip
 *  5. Quote & Follow-Up Context Chip (引用追问) + Muted-Peer Critique Guard:
 *     - Wire carries full referenced answer; UI renders clean prompt + quoted badge
 *     - Clicking Critique when all peers are muted gives explicit toast & does NOT create empty turn
 *  6. Real Reload Persistence (IndexedDB round-trip):
 *     - Reloading page preserves turns, winnerKey, quotedRef, AND wirePrompt (verified by retrying Turn #2 after reload!)
 *  7. Cross-AI Peer Critique + Multi-Turn Exact Framing + Turn Isolation Stepper:
 *     - Latest turn is accurately framed inside every card (never buried below fold, never slicing #1)
 *     - Turn Stepper isolates 1 turn cleanly and restores all turns
 *  8. Split 2-Up Compare Studio + Dual Avatars + A/B Swap + Auto-Scrolling Inline Follow-Up:
 *     - Dual avatars, quoted ref badge, top-strip B-click swaps A<->B, inline follow-up auto-scrolls BOTH panes to new turn
 *  9. Sidebar Collapse Full-Width Arena + Expand restore (Dark Mode)
 * 10. Real Headless Web Chromium (hWeb.launchWeb()) Full Parity:
 *     - Broadcast, 4-panel alignment, docked footer, model switch, winner star, Split Compare, Web reload persistence,
 *       and narrow 700px responsive zero-overflow check!
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR =
  process.env.AEXUS_BOARD_SUPERPOWERS_SHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/143ba806-b2f0-4f08-a0b0-7cd3437dbd1b/screenshots/board-superpowers-verify'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

const LONG_CHINESE_ANSWER = [
  '1. **首行核心结论**：分布式 KV 存储强一致场景优先选 Raft，高并发跨洲读取可叠加 Follower Read 与 Lease Read。',
  '2. **工程权衡要点**：Group Commit 显著降低 fsync 尾部延迟；Snapshot 限速避免压垮主业务 IO。',
  '3. **常见踩坑清单**：时钟漂移导致 Lease 失效、脑裂期间旧 Leader 幻读、大 Value 阻塞心跳帧。',
  '4. **监控关键指标**：Leader 切换频次、Commit Index 落后步长、Apply 队列 P99 耗时与 WAL 磁盘吞吐。',
  '5. **落地演进路径**：先跑通三节点单 Raft Group，再按 Key Range 拆分为 Multi-Raft 并接入自动均衡调度器。',
  '6. **容灾演练建议**：每周注入一次网络分区与慢盘混沌测试，确保切主在 1.5 秒内自动恢复且零丢数。',
].join('\n\n')

const makeReplyFactory = (wireLog) => async ({ providerId, prompt }) => {
  wireLog.push({ providerId, prompt })
  if (providerId === 'chatgpt') {
    await new Promise((r) => setTimeout(r, 40))
    if (prompt.includes('Cross-AI peer review') || prompt.includes('多模型互审')) {
      return { text: '**ChatGPT 互审升级版**：同意 Claude 对脑裂防护的强调，补充一点：跨地域场景应同时开启 Pre-Vote 避免孤立节点抬高 Term。' }
    }
    if (prompt.includes('Referenced Answer') || prompt.includes('参考回答')) {
      return { text: '**ChatGPT 核查结论**：Claude 提到的 Group Commit 与 Snapshot 限速非常关键，建议补充 Raft Pre-Vote 与 Learner 节点配置。' }
    }
    return { text: '**ChatGPT 方案**：采用 Multi-Raft + RocksDB + gRPC，写入路径开启 Pipeline 批量提交，平均写延迟控制在 4ms 以内。' }
  }
  if (providerId === 'claude') {
    await new Promise((r) => setTimeout(r, 120))
    if (prompt.includes('Cross-AI peer review') || prompt.includes('多模型互审')) {
      return { text: '**Claude 互审升级版**：吸收了 ChatGPT 的 Pre-Vote 建议与 DeepSeek 的内存拷贝优化，最终架构在 P99 与一致性间达到平衡。' }
    }
    if (prompt.includes('单栏与双栏追问')) {
      return { text: '**Claude 定向追问回复**：已收到你在双栏对比视图里发起的定向追问，建议将 WAL 与数据目录分盘部署。' }
    }
    return { text: LONG_CHINESE_ANSWER }
  }
  if (providerId === 'deepseek') {
    await new Promise((r) => setTimeout(r, 150))
    if (prompt.includes('Cross-AI peer review') || prompt.includes('多模型互审')) {
      return { text: '**DeepSeek 互审升级版**：综合三位模型，推荐 Raft + Pre-Vote + io_uring 异步落盘，避免内核态频繁切换。' }
    }
    if (prompt.includes('Referenced Answer') || prompt.includes('参考回答')) {
      return { text: '**DeepSeek 核查结论**：赞同第 2 与第 3 点，补充硬件时钟同步（PTP/Chronyd）可进一步收窄 Lease 窗口。' }
    }
    if (prompt.includes('单栏与双栏追问')) {
      return { text: '**DeepSeek 定向追问回复**：WAL 独立 NVMe 盘可彻底隔离 Compaction 写入放大带来的尾延迟抖动。' }
    }
    return { text: '**DeepSeek 分析**：从零拷贝与批量编码切入，日志序列化采用 FlatBuffers + io_uring 可降低 30% CPU 开销。' }
  }
  await new Promise((r) => setTimeout(r, 170))
  return { text: `**${providerId} 回复**：已分析分布式存储一致性权衡并给出可执行检查清单。` }
}

let desktopTornDown = false
try {
  await h.start({
    web: true,
    withExt: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-board-superpowers-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  const wireLog = []
  h.mockExt.setReplyFactory(makeReplyFactory(wireLog))

  await call('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })

  const cgpt = await call('chats.create', { name: 'ChatGPT 架构师', providerId: 'chatgpt', transport: 'chrome_extension' })
  const claude = await call('chats.create', { name: 'Claude 审稿官', providerId: 'claude', transport: 'chrome_extension' })
  const ds = await call('chats.create', { name: 'DeepSeek 内核', providerId: 'deepseek', transport: 'chrome_extension' })
  const gem = await call('chats.create', { name: 'Gemini 研报', providerId: 'gemini', transport: 'chrome_extension' })
  const cgptId = (cgpt.session ?? cgpt).id
  const claudeId = (claude.session ?? claude).id
  const dsId = (ds.session ?? ds).id
  const gemId = (gem.session ?? gem).id

  const desktop = await h.launchElectron({ width: 1280, height: 860 })
  const { page } = desktop
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  await h.openNavView(page, 'chats')
  await page.locator('[data-chats-subpage="board"]').click()

  // 1. Instant Board + Interactive Launchpad (ZERO modal!)
  await page.locator('[data-board-create="true"]').click()
  await expect(page.locator('[data-board-launchpad="true"]')).toBeVisible({ timeout: 6_000 })
  await expect(page.locator('.chats-board-modal')).toHaveCount(0)
  const boardId = await page.locator('.chats-board-layout').getAttribute('data-board-id')
  assert.ok(boardId, 'Expected active board id after instant creation')

  // Inline provider pill arms quick-spawn immediately
  await page.locator('[data-board-launchpad-provider="grok"]').click()
  await expect(page.locator('[data-board-quick-armed-strip="true"]')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('.chats-board-composer-input')).toBeEnabled()
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-launchpad-light-zh.png`) })
  await page.locator('[data-board-launchpad-provider="grok"]').click()
  await page.locator('[data-board-launchpad-all-existing="true"]').click()
  await expect(page.locator('[data-board-card]')).toHaveCount(4, { timeout: 6_000 })

  // 2. Broadcast Turn #1 -> verify ALL 4 fit above composer, docked single-turn footer (zero text slicing!), scrollTop=0, max-scroll clearance
  const composer = page.locator('.chats-board-composer-input')
  await composer.fill('设计一个高可用分布式 KV 存储，给出核心权衡与避坑清单。')
  await composer.press('Enter')
  await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(4, { timeout: 25_000 })

  const claudeCard = page.locator(`[data-board-card="web:${claudeId}"]`)
  const cgptCard = page.locator(`[data-board-card="web:${cgptId}"]`)
  const dsCard = page.locator(`[data-board-card="web:${dsId}"]`)
  const gemCard = page.locator(`[data-board-card="web:${gemId}"]`)

  const turn1Layout = await page.evaluate((cid) => {
    const cards = [...document.querySelectorAll('[data-board-card]')]
    const rects = cards.map((c) => c.getBoundingClientRect())
    const heights = rects.map((r) => Math.round(r.height))
    const composerRect = document.querySelector('.chats-board-composer-wrap').getBoundingClientRect()
    const claudeEl = document.querySelector(`[data-board-card="web:${cid}"]`)
    const body = claudeEl.querySelector('.chats-board-card-body')
    const dock = claudeEl.querySelector('.chats-board-card-dock')
    const bodyRect = body.getBoundingClientRect()
    const dockRect = dock.getBoundingClientRect()
    const moreInDock = Boolean(dock.querySelector('[data-board-card-more]'))
    const legacyBottomBarCount = claudeEl.querySelectorAll('.chats-board-scroll-more-bar').length
    const scrollTopBefore = body.scrollTop
    // Scroll to very bottom and verify last bullet is 100% inside bodyRect (not occluded by footer!)
    body.scrollTop = body.scrollHeight
    const lastBlock = claudeEl.querySelector('.chats-markdown')?.lastElementChild
    const lastBlockRect = lastBlock?.getBoundingClientRect()
    const lastLineClearance = lastBlockRect ? Math.round(bodyRect.bottom - lastBlockRect.bottom) : null
    body.scrollTop = 0
    return {
      heights,
      heightSpread: Math.max(...heights) - Math.min(...heights),
      maxCardBottom: Math.round(Math.max(...rects.map((r) => r.bottom))),
      composerTop: Math.round(composerRect.top),
      scrollTopBefore,
      dockOutsideBody: dockRect.top >= bodyRect.bottom - 1,
      moreInDock,
      legacyBottomBarCount,
      lastLineClearance,
    }
  }, claudeId)

  assert.equal(turn1Layout.scrollTopBefore, 0, `Long single-turn card must start at scrollTop=0, got ${turn1Layout.scrollTopBefore}`)
  assert.ok(turn1Layout.heightSpread <= 2, `Uniform card heights broken: ${JSON.stringify(turn1Layout.heights)}`)
  assert.ok(
    turn1Layout.maxCardBottom <= turn1Layout.composerTop + 4,
    `All 4 cards in 2x2 should fit cleanly above composer on 1280x860 (maxCardBottom=${turn1Layout.maxCardBottom}, composerTop=${turn1Layout.composerTop})`,
  )
  assert.equal(turn1Layout.dockOutsideBody, true, 'Single-turn footer must be docked OUTSIDE .chats-board-card-body so text is never sliced')
  assert.equal(turn1Layout.legacyBottomBarCount, 0, 'Single-turn card must not render double bottom bars')
  assert.equal(turn1Layout.moreInDock, true, 'Overflowing single-turn Claude card must show compact More button inside docked footer')
  assert.ok(
    turn1Layout.lastLineClearance !== null && turn1Layout.lastLineClearance >= -1,
    `Last line at max scroll must be unobstructed above docked footer, got clearance=${turn1Layout.lastLineClearance}px`,
  )
  assert.equal(await claudeCard.locator('.chats-board-turn-divider').count(), 0, 'No redundant #1 divider inside single-turn shared cards')
  assert.ok((await page.locator('.chats-board-fastest-tag').count()) >= 1, 'Expected fastest responder ⚡ indicator')
  assert.equal(await page.locator('[data-board-card] select').count(), 0, 'Board cards must never use native <select>')
  // Destructive delete turn must NOT sit beside Retry in inline card dock (belongs inside ... menu with confirmation!)
  assert.equal(await page.locator('.chats-board-card-dock .codicon-trash, .chats-board-turn-footer .codicon-trash').count(), 0, 'Card dock must not render destructive trash icon next to Retry')
  await cgptCard.locator(`[data-board-card-menu="web:${cgptId}"]`).click()
  const menuDeleteBtn = cgptCard.locator('[data-board-card-delete-turn]')
  await expect(menuDeleteBtn).toBeVisible({ timeout: 3_000 })
  await menuDeleteBtn.click()
  await expect(menuDeleteBtn).toHaveClass(/is-confirming/, { timeout: 2_000 })
  await page.keyboard.press('Escape')
  await expect(cgptCard.locator('.chats-board-turn')).toHaveCount(1)

  // 3. HARD ASSERT Per-Card Live Model Switcher (NO silent skip!)
  const cgptModelBtn = cgptCard.locator(`[data-board-card-model-btn="web:${cgptId}"]`)
  await expect(cgptModelBtn).toBeVisible({ timeout: 5_000 })
  await cgptModelBtn.click()
  const cgptModelMenu = page.locator(`[data-board-model-menu="web:${cgptId}"]`)
  await expect(cgptModelMenu).toBeVisible({ timeout: 5_000 })
  await expect(cgptModelMenu.locator('button', { hasText: 'o3' })).toBeVisible({ timeout: 8_000 })
  // Press Escape -> portaled model menu closes cleanly
  await page.keyboard.press('Escape')
  await expect(cgptModelMenu).toHaveCount(0)
  // Re-open and switch ChatGPT to o3
  await cgptModelBtn.click()
  await expect(cgptModelMenu).toBeVisible({ timeout: 5_000 })
  await cgptModelMenu.locator('button', { hasText: 'o3' }).click()
  const toastEl = page.locator('.chats-board-toast')
  await expect(toastEl).toContainText('o3', { timeout: 5_000 })
  const toastGeom = await page.evaluate(() => {
    const t = document.querySelector('.chats-board-toast')?.getBoundingClientRect()
    const stage = document.querySelector('.chats-board-stage')?.getBoundingClientRect()
    const toolbar = document.querySelector('.chats-board-toolbar')?.getBoundingClientRect()
    const promptBar = document.querySelector('.chats-board-shared-prompt-bar')?.getBoundingClientRect()
    const headers = [...document.querySelectorAll('.chats-board-card-header')].map((h) => h.getBoundingClientRect())
    const overlaps = (a, b) =>
      Boolean(a && b && !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top))
    return t && stage
      ? {
          width: Math.round(t.width),
          leftGap: Math.round(t.left - stage.left),
          overlapsToolbar: overlaps(t, toolbar),
          overlapsPromptBar: overlaps(t, promptBar),
          overlapsAnyHeader: headers.some((h) => overlaps(t, h)),
        }
      : null
  })
  assert.ok(toastGeom && toastGeom.width <= 460 && toastGeom.leftGap > 80, `Toast must be a compact floating pill, not a full-width banner: ${JSON.stringify(toastGeom)}`)
  assert.equal(toastGeom.overlapsToolbar, false, `Toast must not overlap toolbar: ${JSON.stringify(toastGeom)}`)
  assert.equal(toastGeom.overlapsPromptBar, false, `Toast must not overlap Shared Prompt Bar: ${JSON.stringify(toastGeom)}`)
  assert.equal(toastGeom.overlapsAnyHeader, false, `Toast must not overlap card headers: ${JSON.stringify(toastGeom)}`)
  await expect(cgptModelBtn).toContainText('o3', { timeout: 5_000 })

  // Switch Claude model to claude-opus-4 and verify rawModel renders instead of generic "Claude"
  const claudeModelBtn = claudeCard.locator(`[data-board-card-model-btn="web:${claudeId}"]`)
  await expect(claudeModelBtn).toBeVisible({ timeout: 5_000 })
  await claudeModelBtn.click()
  const claudeModelMenu = page.locator(`[data-board-model-menu="web:${claudeId}"]`)
  await expect(claudeModelMenu.locator('button', { hasText: 'claude-opus-4' })).toBeVisible({ timeout: 8_000 })
  await claudeModelMenu.locator('button', { hasText: 'claude-opus-4' }).click()
  await expect(claudeModelBtn).toContainText('claude-opus-4', { timeout: 5_000 })

  // 4. Star Best Pick (★) on Claude -> verify gold highlight, winner chip, AND crown snug next to name!
  await claudeCard.locator('[data-board-card-star]').first().click()
  await expect(claudeCard).toHaveAttribute('data-winner', 'true', { timeout: 4_000 })
  await expect(page.locator('.chats-board-winner-chip')).toContainText('Claude 审稿官')
  const crownGap = await claudeCard.evaluate((card) => {
    const nameRect = card.querySelector('.chats-board-card-name').getBoundingClientRect()
    const crownRect = card.querySelector('.chats-board-card-crown').getBoundingClientRect()
    return Math.round(crownRect.left - nameRect.right)
  })
  assert.ok(crownGap >= 0 && crownGap <= 14, `Gold winner crown must sit snugly beside card name (gap=${crownGap}px)`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-02-winner-model-dock-light.png`) })

  // 5. Quote & Follow-Up Context Chip (引用追问) from Claude card!
  await claudeCard.locator('[data-board-card-quote]').first().click()
  const quoteStrip = page.locator('[data-board-quote-strip="true"]')
  await expect(quoteStrip).toBeVisible({ timeout: 5_000 })
  await expect(quoteStrip).toContainText('Claude 审稿官')
  await quoteStrip.locator('[data-board-quote-intent="verify"]').click()
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-quote-strip-light.png`) })

  wireLog.length = 0
  await composer.fill('重点核查第 2 与第 3 条的工程落地风险。')
  await composer.press('Enter')
  await expect(quoteStrip).toHaveCount(0)
  await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(4, { timeout: 25_000 })
  const quotedWire = wireLog.find((w) => w.providerId === 'chatgpt')
  assert.ok(quotedWire?.prompt.includes('首行核心结论'), 'Wire must include full quoted answer context')
  assert.ok(quotedWire?.prompt.includes('重点核查第 2 与第 3 条'), 'Wire must include user follow-up')

  // Edge case: Mute all 3 peer AIs -> clicking Critique on Claude must give explicit toast & NOT create an empty turn!
  for (const key of [`web:${cgptId}`, `web:${dsId}`, `web:${gemId}`]) {
    await page.locator(`[data-board-card-mute="${key}"]`).click()
  }
  const turnsBeforeMutedCritique = await claudeCard.locator('.chats-board-turn').count()
  await claudeCard.locator('[data-board-card-critique]').last().click()
  await expect(page.locator('.chats-board-toast')).toContainText(/静音|paused/i, { timeout: 5_000 })
  assert.equal(await claudeCard.locator('.chats-board-turn').count(), turnsBeforeMutedCritique, 'Muted-peer critique must not create empty turn')
  for (const key of [`web:${cgptId}`, `web:${dsId}`, `web:${gemId}`]) {
    await page.locator(`[data-board-card-mute="${key}"]`).click()
  }

  // 6. REAL RELOAD PERSISTENCE CHECK (IndexedDB round-trip of winnerKey, quotedRef, AND wirePrompt!)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await h.openNavView(page, 'chats')
  await page.locator('[data-chats-subpage="board"]').click()
  await expect(page.locator(`[data-board-item="${boardId}"]`)).toBeVisible({ timeout: 10_000 })
  await page.locator(`[data-board-item="${boardId}"]`).click()
  await expect(claudeCard.locator('.chats-board-turn')).toHaveCount(2, { timeout: 10_000 })
  // Winner star on Turn #1 survived reload!
  await expect(claudeCard.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'true')
  // Quoted reference badge on Turn #2 survived reload!
  await expect(cgptCard.locator('.chats-board-quote-ref-pill').last()).toContainText('Claude 审稿官 #1')
  // Retry Turn #2 on ChatGPT AFTER reload -> verify wirePrompt survived IndexedDB round-trip!
  wireLog.length = 0
  await cgptCard.locator('.chats-board-turn').last().locator('button[aria-label="重试此轮"], button[aria-label="Retry this turn"]').click()
  await expect(cgptCard.locator('.chats-board-status-pill.is-done')).toBeVisible({ timeout: 25_000 })
  const retriedWire = wireLog.find((w) => w.providerId === 'chatgpt')
  assert.ok(
    retriedWire?.prompt.includes('首行核心结论') && retriedWire?.prompt.includes('重点核查第 2 与第 3 条'),
    `Post-reload retry of quoted turn must preserve full wirePrompt, got: ${retriedWire?.prompt?.slice(0, 120)}`,
  )

  // 7. 1-Click Cross-AI Peer Critique (Turn #3) + Exact Multi-Turn Top Framing + Turn Isolation Stepper!
  wireLog.length = 0
  const peerBtn = page.locator('[data-board-peer-critique="true"]')
  await expect(peerBtn).toBeVisible({ timeout: 5_000 })
  await peerBtn.click()
  await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(4, { timeout: 25_000 })
  assert.ok(wireLog.some((w) => w.prompt.includes('多模型互审') && w.prompt.includes('Claude 审稿官')), 'Peer critique wire must carry peer answers')
  await page.waitForTimeout(180)

  // Verify EVERY card's Turn #3 is framed cleanly inside its scroll viewport (never below fold!)
  const multiTurnFraming = await page.evaluate(() => {
    return [...document.querySelectorAll('[data-board-card]')].map((card) => {
      const key = card.getAttribute('data-board-card')
      const body = card.querySelector('.chats-board-card-body')
      const lastTurn = card.querySelectorAll('.chats-board-turn')
      const turnEl = lastTurn[lastTurn.length - 1]
      const bodyRect = body.getBoundingClientRect()
      const turnRect = turnEl.getBoundingClientRect()
      return {
        key,
        turnTopDelta: Math.round(turnRect.top - bodyRect.top),
        visibleInsideBody: turnRect.top >= bodyRect.top - 4 && turnRect.top < bodyRect.bottom - 24,
      }
    })
  })
  for (const f of multiTurnFraming) {
    assert.equal(f.visibleInsideBody, true, `Multi-turn latest turn must be framed cleanly inside viewport: ${JSON.stringify(f)}`)
  }

  // Turn Stepper isolation (#3/3 -> 1 turn per card -> restore 3 turns per card!)
  const scopeBtn = page.locator('[data-board-turn-scope-toggle="true"]')
  await expect(scopeBtn).toContainText('#3/3')
  await scopeBtn.click()
  await expect(claudeCard.locator('.chats-board-turn')).toHaveCount(1)
  await scopeBtn.click()
  await expect(claudeCard.locator('.chats-board-turn')).toHaveCount(3)

  // 8. Head-to-Head Split 2-Up Compare Studio (Dual Avatars + Quoted Ref + A/B Swap + Auto-Scrolling Inline Follow-Up!)
  await page.locator('[data-board-split-compare="true"]').click()
  const splitModal = page.locator('[data-board-focus-split="true"]')
  await expect(splitModal).toBeVisible({ timeout: 6_000 })
  await expect(splitModal.locator('[data-board-focus-pane]')).toHaveCount(2)
  await expect(splitModal.locator('.chats-board-focus-dual-avatars')).toBeVisible()
  // Switch Side B to DeepSeek via mini-pill!
  await splitModal.locator(`[data-board-focus-compare-pick="web:${dsId}"]`).click()
  await expect(splitModal.locator(`[data-board-focus-pane="web:${dsId}"]`)).toBeVisible()
  // Verify Turn #2 quoted ref badge renders inside Split Compare!
  await expect(splitModal.locator('.chats-board-quote-ref-pill').first()).toContainText('Claude 审稿官 #1')
  // Test top-strip Side B click swaps A <-> B cleanly, then swap back!
  await splitModal.locator(`[data-board-focus-tab="web:${dsId}"]`).click()
  await expect(splitModal).toHaveAttribute('data-board-focus-modal', `web:${dsId}`)
  await splitModal.locator(`[data-board-focus-tab="web:${claudeId}"]`).click()
  await expect(splitModal).toHaveAttribute('data-board-focus-modal', `web:${claudeId}`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-04-split-compare-light.png`) })

  // Send targeted inline follow-up Turn #4 right from inside Split Compare & wait for BOTH to finish!
  const focusInput = splitModal.locator('[data-board-focus-followup="true"]')
  await focusInput.fill('单栏与双栏追问：WAL 与数据目录需要物理分盘吗？')
  await focusInput.press('Enter')
  await expect(splitModal).toContainText('建议将 WAL 与数据目录分盘部署', { timeout: 25_000 })
  await expect(splitModal).toContainText('WAL 独立 NVMe 盘', { timeout: 25_000 })
  await expect(splitModal.locator('.chats-board-focus-pane-bar .chats-board-status-pill.is-done')).toHaveCount(2, { timeout: 25_000 })
  await page.waitForTimeout(220)

  // Verify BOTH Split Compare panes auto-scrolled so Turn #4 is visible inside pane viewport!
  const splitScrollCheck = await splitModal.evaluate((modal) => {
    return [...modal.querySelectorAll('[data-board-focus-pane]')].map((pane) => {
      const key = pane.getAttribute('data-board-focus-pane')
      const body = pane.querySelector('.chats-board-focus-body')
      const turns = pane.querySelectorAll('[data-board-focus-turn]')
      const last = turns[turns.length - 1]
      const bRect = body.getBoundingClientRect()
      const tRect = last.getBoundingClientRect()
      return {
        key,
        turnCount: turns.length,
        visibleInPane: tRect.top >= bRect.top - 8 && tRect.top < bRect.bottom - 24,
      }
    })
  })
  for (const s of splitScrollCheck) {
    assert.equal(s.visibleInPane, true, `Split Compare pane must auto-scroll to new inline follow-up turn: ${JSON.stringify(s)}`)
  }

  // Close Split Compare -> switch to Dark Mode -> verify settled Dark Split Compare & Collapsed Sidebar Full-Width Arena!
  await page.keyboard.press('Escape')
  await expect(splitModal).toHaveCount(0)

  await electronCall('settings.set', {
    language: 'zh-CN',
    theme: 'midnight',
    shellTheme: 'dark',
    viewAppearance: { messages: { theme: 'midnight' }, news: { theme: 'midnight' }, chats: { theme: 'midnight' } },
  })
  await page.waitForTimeout(350)

  await page.locator('[data-board-split-compare="true"]').click()
  await expect(page.locator('[data-board-focus-split="true"]')).toBeVisible({ timeout: 5_000 })
  await page.waitForTimeout(180)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-05-split-compare-dark.png`) })
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-board-focus-split="true"]')).toHaveCount(0)

  // 9. Collapse Sidebar into Full-Width Multi-AI Arena!
  await page.locator('[data-board-collapse-sidebar="true"]').click()
  await expect(page.locator('.chats-view')).toHaveAttribute('data-sidebar-collapsed', 'true')
  await expect(page.locator('[data-chats-sidebar-expand="true"]')).toBeVisible()
  await page.waitForTimeout(220)
  // Verify Turn #4 on Claude & DeepSeek is cleanly framed inside full-width cards too!
  const darkFraming = await page.evaluate((cid) => {
    const card = document.querySelector(`[data-board-card="web:${cid}"]`)
    const body = card.querySelector('.chats-board-card-body')
    const turns = card.querySelectorAll('.chats-board-turn')
    const last = turns[turns.length - 1]
    const bRect = body.getBoundingClientRect()
    const tRect = last.getBoundingClientRect()
    return {
      turnCount: turns.length,
      visibleInCard: tRect.top >= bRect.top - 4 && tRect.top < bRect.bottom - 20,
    }
  }, claudeId)
  assert.equal(darkFraming.visibleInCard, true, `Claude card latest turn #4 must remain visible in viewport: ${JSON.stringify(darkFraming)}`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-06-fullwidth-collapsed-dark.png`) })
  await page.locator('[data-chats-sidebar-expand="true"]').click()
  await expect(page.locator('.chats-board-sidebar')).toBeVisible()

  // 9b. CROSS-CLIENT CORE SYNC (Desktop -> Core -> Web + Live chats:changed Sync):
  //     1) Verify Desktop persisted all 4 turns, quotedRef & winnerKey into Core, and live external Core RPC
  //        updates Desktop immediately via chats:changed without reload.
  //     2) Close Desktop, start Core Web server on the SAME AEXUS_BOT_HOME, open brand-new Headless Web Chromium
  //        (empty IndexedDB) -> verify all 4 Desktop turns, quotedRef & winnerKey appear on Web, AND live winner
  //        toggle on a second Web tab syncs instantaneously to the first Web tab via WebSocket chats:changed!
  await electronCall('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })
  await page.waitForTimeout(250)

  // Wait until Desktop has flushed all 4 turns + winnerKey + quotedRef to Core on disk
  let coreHistory = null
  for (let i = 0; i < 40; i++) {
    const res = await h.rpc('chats.board-history', { id: boardId, limit: 20 })
    if (res.ok && res.data?.turns?.length === 4 && res.data.turns[0]?.winnerKey === `web:${claudeId}` && res.data.turns[1]?.quotedRef?.sourceKey === `web:${claudeId}`) {
      coreHistory = res.data
      break
    }
    await page.waitForTimeout(150)
  }
  assert.ok(coreHistory, 'Desktop must flush all 4 turns, winnerKey & quotedRef to Core via chats.board-turn-save')
  const turn1Id = coreHistory.turns[0].id

  // Live Core -> Desktop sync without reload (via external UNIX socket RPC -> chats:changed IPC)
  const rpcSwitchDs = await h.rpc('chats.board-turn-save', { id: boardId, turnId: turn1Id, winnerKey: `web:${dsId}` })
  assert.ok(rpcSwitchDs.ok, `chats.board-turn-save live desktop sync failed: ${rpcSwitchDs.error}`)
  await expect(dsCard.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 })
  await expect(claudeCard.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'false', { timeout: 10_000 })
  const rpcRestoreClaude = await h.rpc('chats.board-turn-save', { id: boardId, turnId: turn1Id, winnerKey: `web:${claudeId}` })
  assert.ok(rpcRestoreClaude.ok, `chats.board-turn-save restore failed: ${rpcRestoreClaude.error}`)
  await expect(claudeCard.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 })

  await desktop.assertHidden()
  assert.deepEqual(h.pageErrors, [], `Desktop pageErrors: ${JSON.stringify(h.pageErrors)}`)

  // Hand off the SAME AEXUS_BOT_HOME from Electron Desktop to Core Web server (AEXUS_BOT_WEB=1)
  await h.stopElectron()
  await h.core.start()

  const syncedWeb = await h.launchWeb({ width: 1280, height: 840 })
  const syncedWebPage = syncedWeb.page
  await h.openNavView(syncedWebPage, 'chats')
  await syncedWebPage.locator('[data-chats-subpage="board"]').click()
  await expect(syncedWebPage.locator(`[data-board-item="${boardId}"]`)).toBeVisible({ timeout: 10_000 })
  await syncedWebPage.locator(`[data-board-item="${boardId}"]`).click()
  const webSyncedClaude = syncedWebPage.locator(`[data-board-card="web:${claudeId}"]`)
  const webSyncedCgpt = syncedWebPage.locator(`[data-board-card="web:${cgptId}"]`)
  await expect(webSyncedClaude.locator('.chats-board-turn')).toHaveCount(4, { timeout: 10_000 })
  await expect(webSyncedClaude.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'true', { timeout: 8_000 })
  await expect(webSyncedCgpt.locator('.chats-board-quote-ref-pill').first()).toContainText('Claude 审稿官 #1', { timeout: 8_000 })

  // Live Web Tab 2 -> Web Tab 1 winner sync via WebSocket chats:changed without reload!
  const syncedWebPage2 = await syncedWeb.openNewTab()
  await h.openNavView(syncedWebPage2, 'chats')
  await syncedWebPage2.locator('[data-chats-subpage="board"]').click()
  await expect(syncedWebPage2.locator(`[data-board-item="${boardId}"]`)).toBeVisible({ timeout: 10_000 })
  await syncedWebPage2.locator(`[data-board-item="${boardId}"]`).click()
  const webSynced2Cgpt = syncedWebPage2.locator(`[data-board-card="web:${cgptId}"]`)
  const webSynced2Claude = syncedWebPage2.locator(`[data-board-card="web:${claudeId}"]`)
  await expect(webSynced2Claude.locator('.chats-board-turn')).toHaveCount(4, { timeout: 10_000 })
  await expect(webSynced2Cgpt.locator('.chats-board-turn')).toHaveCount(3, { timeout: 10_000 })
  await webSynced2Cgpt.locator('[data-board-card-star]').first().click()
  await expect(webSynced2Cgpt.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })
  await expect(webSyncedCgpt.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 })
  await expect(webSyncedClaude.locator('[data-board-card-star]').first()).toHaveAttribute('aria-pressed', 'false', { timeout: 10_000 })
  await syncedWebPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-06b-cross-client-synced-web.png`) })
  await syncedWebPage2.close()

  // Cross-client turn deletion + anti-resurrection check (Core delete -> live Web sync -> stale save blocked -> stays gone after reload!)
  const turn4Id = coreHistory.turns[3].id
  const delRes = await h.rpc('chats.board-clear-history', { id: boardId, turnId: turn4Id })
  assert.ok(delRes.ok, `chats.board-clear-history single turn failed: ${delRes.error}`)
  await expect(webSyncedClaude.locator('.chats-board-turn')).toHaveCount(3, { timeout: 10_000 })
  const zombieRes = await h.rpc('chats.board-turn-save', { id: boardId, turnId: turn4Id, prompt: 'Stale client zombie save' })
  assert.equal(zombieRes.ok, false, 'Stale board-turn-save for deleted turn must be rejected by Core tombstone')
  await syncedWebPage.reload({ waitUntil: 'domcontentloaded' })
  await h.openNavView(syncedWebPage, 'chats')
  await syncedWebPage.locator('[data-chats-subpage="board"]').click()
  await syncedWebPage.locator(`[data-board-item="${boardId}"]`).click()
  await expect(syncedWebPage.locator(`[data-board-card="web:${claudeId}"] .chats-board-turn`)).toHaveCount(3, { timeout: 10_000 })
  await syncedWebPage.close()

  assert.deepEqual(h.pageErrors, [], `Synced Web pageErrors: ${JSON.stringify(h.pageErrors)}`)
  desktopTornDown = true
  await h.teardown()

  // 10. Real Headless Web Chromium Full Parity Check (Broadcast + Alignment + Model Switch + Split Compare + Reload + 700px Narrow!)
  const hWeb = new E2EChatsHarness()
  try {
    await hWeb.start({
      web: true,
      withExt: true,
      strictExt: true,
      envOverrides: {
        AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: hWeb.makeTempDir('aexus-board-web-profile-'),
        AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
      },
    })
    const webWireLog = []
    hWeb.mockExt.setReplyFactory(makeReplyFactory(webWireLog))
    const webCall = async (cmd, args = {}) => {
      const r = await hWeb.rpc(cmd, args)
      assert.ok(r.ok, `web ${cmd}: ${r.error}`)
      return r.data
    }
    await webCall('chats.connect', {}).catch(() => {})
    await hWeb.mockExt.waitForConnection(8_000)
    await webCall('settings.set', {
      language: 'zh-CN',
      theme: 'violet',
      shellTheme: 'light',
      viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
    })
    const wCgpt = await webCall('chats.create', { name: 'ChatGPT Web', providerId: 'chatgpt', transport: 'chrome_extension' })
    const wClaude = await webCall('chats.create', { name: 'Claude Web', providerId: 'claude', transport: 'chrome_extension' })
    await webCall('chats.create', { name: 'DeepSeek Web', providerId: 'deepseek', transport: 'chrome_extension' })
    await webCall('chats.create', { name: 'Gemini Web', providerId: 'gemini', transport: 'chrome_extension' })
    const wCgptId = (wCgpt.session ?? wCgpt).id
    const wClaudeId = (wClaude.session ?? wClaude).id

    const webSurface = await hWeb.launchWeb({ width: 1280, height: 840 })
    const webPage = webSurface.page
    await hWeb.openNavView(webPage, 'chats')
    await webPage.locator('[data-chats-subpage="board"]').click()
    await expect(webPage.locator('.chats-board-toolbar')).toBeVisible({ timeout: 10_000 })
    await webPage.locator('[data-board-create="true"]').click()
    await expect(webPage.locator('[data-board-launchpad="true"]')).toBeVisible({ timeout: 6_000 })
    const webBoardId = await webPage.locator('.chats-board-layout').getAttribute('data-board-id')
    await webPage.locator('[data-board-launchpad-all-existing="true"]').click()
    await expect(webPage.locator('[data-board-card]')).toHaveCount(4, { timeout: 8_000 })

    // Send real broadcast on Web client & verify ALL 4 complete!
    const webComposer = webPage.locator('.chats-board-composer-input')
    await webComposer.fill('Web 端实战评测：请对比 Raft 与 Paxos 的工程实现复杂度。')
    await webComposer.press('Enter')
    await expect(webPage.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(4, { timeout: 25_000 })

    // Measure 4-panel horizontal alignment, uniform height, viewport fit, docked footer, zero overflow on Web!
    const webMetrics = await webPage.evaluate((cid) => {
      const toolbar = document.querySelector('.chats-board-toolbar').getBoundingClientRect()
      const promptBar = document.querySelector('.chats-board-shared-prompt-bar').getBoundingClientRect()
      const grid = document.querySelector('.chats-board-grid').getBoundingClientRect()
      const composerWrap = document.querySelector('.chats-board-composer-wrap').getBoundingClientRect()
      const cards = [...document.querySelectorAll('[data-board-card]')].map((c) => c.getBoundingClientRect())
      const heights = cards.map((c) => Math.round(c.height))
      const claudeEl = document.querySelector(`[data-board-card="web:${cid}"]`)
      const bodyRect = claudeEl.querySelector('.chats-board-card-body').getBoundingClientRect()
      const dockRect = claudeEl.querySelector('.chats-board-card-dock').getBoundingClientRect()
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        leftMaxDelta: Number(Math.max(Math.abs(toolbar.left - grid.left), Math.abs(promptBar.left - grid.left), Math.abs(composerWrap.left - grid.left)).toFixed(1)),
        rightMaxDelta: Number(Math.max(Math.abs(toolbar.right - grid.right), Math.abs(promptBar.right - grid.right), Math.abs(composerWrap.right - grid.right)).toFixed(1)),
        heightSpread: Math.max(...heights) - Math.min(...heights),
        maxCardBottom: Math.round(Math.max(...cards.map((c) => c.bottom))),
        composerTop: Math.round(composerWrap.top),
        dockOutsideBody: dockRect.top >= bodyRect.bottom - 1,
      }
    }, wClaudeId)
    assert.equal(webMetrics.overflowX, false, `Web client must have ZERO horizontal overflow: ${JSON.stringify(webMetrics)}`)
    assert.ok(webMetrics.leftMaxDelta <= 1.5 && webMetrics.rightMaxDelta <= 1.5, `Web 4-panel alignment drifted: ${JSON.stringify(webMetrics)}`)
    assert.ok(webMetrics.heightSpread <= 2, `Web card heights uneven: ${JSON.stringify(webMetrics)}`)
    assert.ok(webMetrics.maxCardBottom <= webMetrics.composerTop + 4, `Web 2x2 cards should fit above composer at 1280x840: ${JSON.stringify(webMetrics)}`)
    assert.equal(webMetrics.dockOutsideBody, true, 'Web single-turn footer must be docked cleanly outside card body')

    // Switch model on Web client via Per-Card Model Switcher + Star winner + Open Split Compare!
    const wModelBtn = webPage.locator(`[data-board-card-model-btn="web:${wCgptId}"]`)
    await expect(wModelBtn).toBeVisible({ timeout: 5_000 })
    await wModelBtn.click()
    const wModelMenu = webPage.locator(`[data-board-model-menu="web:${wCgptId}"]`)
    await expect(wModelMenu.locator('button', { hasText: 'o3' })).toBeVisible({ timeout: 8_000 })
    await wModelMenu.locator('button', { hasText: 'o3' }).click()
    await expect(wModelBtn).toContainText('o3', { timeout: 5_000 })
    await webPage.locator(`[data-board-card="web:${wClaudeId}"] [data-board-card-star]`).first().click()
    await expect(webPage.locator('.chats-board-winner-chip')).toContainText('Claude Web')
    await webPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-07-web-client-board.png`) })

    await webPage.locator('[data-board-split-compare="true"]').click()
    await expect(webPage.locator('[data-board-focus-split="true"]')).toBeVisible({ timeout: 6_000 })
    await webPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-08-web-client-split.png`) })
    await webPage.keyboard.press('Escape')

    // Reload Web page -> verify turns & winner star survive reload!
    await webPage.reload({ waitUntil: 'domcontentloaded' })
    await hWeb.openNavView(webPage, 'chats')
    await webPage.locator('[data-chats-subpage="board"]').click()
    await webPage.locator(`[data-board-item="${webBoardId}"]`).click()
    await expect(webPage.locator(`[data-board-card="web:${wClaudeId}"]`)).toHaveAttribute('data-winner', 'true', { timeout: 8_000 })

    // Narrow Web viewport (700x800) responsiveness check:
    // - Compact single-row switcher bar collapses bulky sidebar (<= 120px height, NOT 340px!)
    // - Active AI card & its docked bottom footer sit 100% unobstructed above composer (ZERO slicing!)
    // - Drawer toggle expands/collapses full board list cleanly
    // - Zero horizontal overflow!
    await webPage.setViewportSize({ width: 700, height: 800 })
    await webPage.waitForTimeout(260)
    const narrowGeom = await webPage.evaluate(() => {
      const sidebar = document.querySelector('.chats-board-sidebar')?.getBoundingClientRect()
      const narrowBar = document.querySelector('[data-board-narrow-bar="true"]')?.getBoundingClientRect()
      const firstCard = document.querySelector('[data-board-card]')
      const dock = firstCard?.querySelector('.chats-board-card-dock')?.getBoundingClientRect()
      const composerWrap = document.querySelector('.chats-board-composer-wrap')?.getBoundingClientRect()
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        sidebarHeight: sidebar ? Math.round(sidebar.height) : 0,
        narrowBarVisible: Boolean(narrowBar && narrowBar.height >= 28),
        dockBottom: dock ? Math.round(dock.bottom) : null,
        composerTop: composerWrap ? Math.round(composerWrap.top) : null,
      }
    })
    assert.equal(narrowGeom.overflowX, false, `Narrow 700px Web Board must have ZERO horizontal overflow: ${JSON.stringify(narrowGeom)}`)
    assert.equal(narrowGeom.narrowBarVisible, true, `Narrow 700px Board must show compact switcher bar: ${JSON.stringify(narrowGeom)}`)
    assert.ok(narrowGeom.sidebarHeight <= 125, `Narrow 700px collapsed sidebar must stay compact (<=125px), got ${narrowGeom.sidebarHeight}px`)
    assert.ok(
      narrowGeom.dockBottom !== null && narrowGeom.composerTop !== null && narrowGeom.dockBottom <= narrowGeom.composerTop + 2,
      `Narrow 700px card docked footer must NOT be sliced behind composer: ${JSON.stringify(narrowGeom)}`,
    )
    await webPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-09-web-client-narrow-700px.png`) })
    // Verify narrow drawer toggle expands and closes full board directory cleanly
    await webPage.locator('[data-board-narrow-drawer-toggle="true"]').click()
    await expect(webPage.locator('.chats-board-layout')).toHaveAttribute('data-narrow-drawer', 'open')
    await expect(webPage.locator('.chats-board-directory-scroll')).toBeVisible()
    await webPage.locator('[data-board-narrow-drawer-toggle="true"]').click()
    await expect(webPage.locator('.chats-board-layout')).toHaveAttribute('data-narrow-drawer', 'closed')

    assert.deepEqual(hWeb.pageErrors, [], `Web pageErrors: ${JSON.stringify(hWeb.pageErrors)}`)
  } finally {
    await hWeb.teardown({ checkUserState: false })
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        tag: TAG,
        verified: [
          'interactive-launchpad',
          'viewport-fit-2x2-above-composer',
          'docked-single-turn-footer-zero-slicing',
          'max-scroll-last-line-clearance',
          'per-card-live-model-switch-lazy-load',
          'winner-star-crown-snug-alignment',
          'quote-context-chip-and-wire',
          'muted-peer-critique-guard',
          'real-reload-persistence-and-post-reload-wire-retry',
          'cross-ai-peer-critique-and-exact-multiturn-framing',
          'turn-isolation-stepper',
          'split-2up-dual-avatars-ab-swap-autoscroll-followup',
          'sidebar-collapse-fullwidth-dark',
          'cross-client-core-sync-desktop-and-web',
          'web-client-full-e2e-alignment-reload-narrow-700px',
        ],
        screenshots: SHOT_DIR,
      },
      null,
      2,
    ),
  )
} finally {
  if (!desktopTornDown) await h.teardown().catch(() => {})
}
