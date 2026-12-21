// Verifies MessageReceipt suppresses noisy error states/pills for historical former-member deliveries
// while preserving full retry/reassign/attention behavior for current active group members.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-receipt-former-'))
let browser

const fixtureSource = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { MessageReceipt } from ${JSON.stringify(path.join(renderer, 'chat/MessageReceipt.tsx'))}
import { setInterfaceLanguage, translate as uiText } from ${JSON.stringify(path.join(renderer, 'i18n/index.ts'))}

setInterfaceLanguage('en')
const at = 1700000000000
const activeMembers = [
  { id: 'active-1', title: 'Active Writer', ready: true },
  { id: 'active-2', title: 'Backup Writer', ready: true },
]
const memberName = (id) => activeMembers.find((m) => m.id === id)?.title ?? uiText('Former member')
const canOpen = (id) => activeMembers.some((m) => m.id === id)
const onRetry = async (ids) => { window.retriedIds.push(ids) }
const onReassign = async (fromId, toId) => { window.reassigned.push([fromId, toId]) }
const onPeek = (id) => { window.peekedIds.push(id) }

function App() {
  return (
    <div className="app">
      <section data-case="all-former-failed">
        <MessageReceipt
          members={activeMembers}
          memberName={memberName}
          canOpenRecipient={canOpen}
          onRetry={onRetry}
          onReassign={onReassign}
          onPeekRecipient={onPeek}
          deliveries={[
            { employeeId: 'former-1', mode: 'work', status: 'failed', error: 'Employee deleted' },
            { employeeId: 'former-2', mode: 'work', status: 'failed', error: 'Employee deleted' },
            { employeeId: 'former-3', mode: 'work', status: 'interrupted' },
            { employeeId: 'former-4', mode: 'awareness', status: 'failed' },
            { employeeId: 'former-5', mode: 'awareness', status: 'interrupted' },
          ]}
        />
      </section>
      <section data-case="all-former-read">
        <MessageReceipt
          members={activeMembers}
          memberName={memberName}
          canOpenRecipient={canOpen}
          onRetry={onRetry}
          onReassign={onReassign}
          deliveries={[
            { employeeId: 'former-1', mode: 'work', status: 'completed', deliveredAt: at + 1000, readAt: at + 2000 },
            { employeeId: 'former-2', mode: 'work', status: 'failed' },
            { employeeId: 'former-3', mode: 'awareness', status: 'interrupted' },
          ]}
        />
      </section>
      <section data-case="mixed-active-ok-former-failed">
        <MessageReceipt
          members={activeMembers}
          memberName={memberName}
          canOpenRecipient={canOpen}
          onRetry={onRetry}
          onReassign={onReassign}
          onPeekRecipient={onPeek}
          deliveries={[
            { employeeId: 'active-1', mode: 'work', status: 'completed', deliveredAt: at + 1000, readAt: at + 2000 },
            { employeeId: 'former-1', mode: 'work', status: 'failed' },
            { employeeId: 'former-2', mode: 'awareness', status: 'interrupted' },
          ]}
        />
      </section>
      <section data-case="mixed-active-failed-former-failed">
        <MessageReceipt
          members={activeMembers}
          memberName={memberName}
          canOpenRecipient={canOpen}
          onRetry={onRetry}
          onReassign={onReassign}
          onPeekRecipient={onPeek}
          deliveries={[
            { employeeId: 'active-1', mode: 'work', status: 'failed', error: 'Temporary timeout' },
            { employeeId: 'former-1', mode: 'work', status: 'failed', error: 'Employee deleted' },
          ]}
        />
      </section>
    </div>
  )
}

createRoot(document.getElementById('root')).render(<App />)
`

try {
  await build({
    stdin: { contents: fixtureSource, resolveDir: renderer, loader: 'tsx' },
    bundle: true,
    outfile: path.join(temp, 'app.js'),
    jsx: 'automatic',
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' },
    logLevel: 'silent',
  })

  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) })
  const page = await browser.newPage({ viewport: { width: 920, height: 820 } })
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))

  await page.route('https://receipt-former.test/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div></body></html>' }),
  )
  await page.goto('https://receipt-former.test/')
  await page.evaluate(() => {
    window.retriedIds = []
    window.reassigned = []
    window.peekedIds = []
  })
  if (fs.existsSync(path.join(temp, 'app.css'))) {
    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'app.css'), 'utf8') })
  }
  await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'app.js'), 'utf8') })

  const dialog = page.getByRole('dialog', { name: 'Message delivery details', exact: true })

  // Case 1: All former members failed/interrupted -> calm "Sending", no warning, no capsule strip, no Retry in popover
  const c1 = page.locator('[data-case=all-former-failed]')
  const c1Badge = c1.locator('.message-receipt')
  await expect(c1Badge).toHaveAttribute('data-receipt-state', 'sending')
  await expect(c1Badge).toHaveText('Sending')
  await expect(c1Badge).not.toHaveAttribute('data-receipt-attention')
  await expect(c1Badge.locator('.message-receipt-attention')).toHaveCount(0)
  await expect(c1.locator('.receipt-capsule-strip')).toHaveCount(0)

  await c1Badge.click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('listitem')).toHaveCount(5)
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Live tools', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Retry undelivered', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // Case 2: All former members, 1 read + 2 failed -> calm "Received 1/3", no warning, no capsule strip
  const c2 = page.locator('[data-case=all-former-read]')
  const c2Badge = c2.locator('.message-receipt')
  await expect(c2Badge).toHaveAttribute('data-receipt-state', 'received')
  await expect(c2Badge).toHaveText('Received 1/3')
  await expect(c2Badge).not.toHaveAttribute('data-receipt-attention')
  await expect(c2Badge.locator('.message-receipt-attention')).toHaveCount(0)
  await expect(c2.locator('.receipt-capsule-strip')).toHaveCount(0)

  // Case 3: Active member completed + former members failed -> calm "Received 1/3", no warning, only active capsule
  const c3 = page.locator('[data-case=mixed-active-ok-former-failed]')
  const c3Badge = c3.locator('.message-receipt')
  await expect(c3Badge).toHaveAttribute('data-receipt-state', 'received')
  await expect(c3Badge).not.toHaveAttribute('data-receipt-attention')
  await expect(c3Badge.locator('.message-receipt-attention')).toHaveCount(0)
  await expect(c3.locator('.receipt-capsule')).toHaveCount(1)
  await expect(c3.locator('[data-receipt-capsule="active-1"]')).toBeVisible()
  await expect(c3.locator('[data-receipt-capsule="former-1"]')).toHaveCount(0)
  await expect(c3.locator('[data-receipt-capsule="former-2"]')).toHaveCount(0)
  await expect(c3.locator('.receipt-capsule-action')).toHaveCount(0)

  // Case 4: Active member failed + former member failed -> attention=1 (active only), only active capsule, retry only active
  const c4 = page.locator('[data-case=mixed-active-failed-former-failed]')
  const c4Badge = c4.locator('.message-receipt')
  await expect(c4Badge).toHaveAttribute('data-receipt-state', 'failed')
  await expect(c4Badge).toHaveAttribute('data-receipt-attention', '1')
  await expect(c4.locator('.receipt-capsule')).toHaveCount(1)
  await expect(c4.locator('[data-receipt-capsule="active-1"]')).toBeVisible()
  await expect(c4.locator('[data-receipt-capsule="former-1"]')).toHaveCount(0)
  await expect(c4.locator('[data-receipt-retry-one="active-1"]')).toBeVisible()
  await expect(c4.locator('[data-receipt-reassign-trigger="active-1"]')).toBeVisible()

  await c4Badge.click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('listitem')).toHaveCount(2)
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: 'Live tools', exact: true })).toHaveCount(1)
  await dialog.getByRole('button', { name: 'Retry undelivered', exact: true }).click()
  assert.deepEqual(await page.evaluate(() => window.retriedIds), [['active-1']])
  await page.keyboard.press('Escape')

  assert.deepEqual(errors, [])
  console.log('PASS message-receipt-former-member-ui-test: all 4 historical/mixed former-member scenarios verified')
} finally {
  await browser?.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
