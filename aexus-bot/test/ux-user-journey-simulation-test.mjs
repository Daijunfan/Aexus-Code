// Comprehensive Real-User Journey & Visual UX Simulation Harness.
// Walks through realistic user workflows across Messages, Settings, Library, Study Studio,
// File Inspector, Cloud Hosts, and Mission Notebook (in both zh-CN & en, Light & Dark themes,
// and standard + narrow viewports), capturing screenshots and auditing every screen for:
//   1. Console/page errors, failed network requests, and broken images
//   2. Clipped/overflowing buttons, tabs, inputs, dialogs, and popovers
//   3. WCAG contrast failures in both light and dark themes
//   4. Untranslated UI copy leaks in zh-CN and en modes
//   5. Navigation history (Back/Forward/Breadcrumbs), Escape/modal behavior, and state persistence
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chromium, _electron as electron, expect } from '@playwright/test';
import { fixtureCore } from './fixtures/headless-core.mjs';
import { desktopExecutable } from './fixtures/desktop-app.mjs';

const root = process.cwd();
const require = createRequire(import.meta.url);
const web = process.argv.includes('--web');
const mode = web ? 'web' : 'desktop';
const outDir = path.resolve(
  process.env.AEXUS_BOT_UX_SIM_OUT || path.join(os.tmpdir(), 'aexus-ux-sim-' + mode),
);
fs.mkdirSync(outDir, { recursive: true });

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ux-sim-home-')));
const wsRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ux-sim-ws-')));
const probe = net.createServer();
await new Promise((r) => probe.listen(0, '127.0.0.1', r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));

let f, app, browser, page;
const findings = [];
const runtimeErrors = [];
const rpc = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args });

async function setViewport(width, height) {
  if (!web && app) {
    await app.evaluate(
      ({ BrowserWindow }, [w, h]) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (win) win.setSize(w, h);
      },
      [width, height],
    );
  }
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(140);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function auditScreen(stepId, options = {}) {
  await page.waitForTimeout(150);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const shotPath = path.join(outDir, `${stepId}.png`);
  await page.screenshot({ path: shotPath, animations: 'disabled' });

  const report = await page.evaluate((opts) => {
    const issues = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) < 0.05) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    };

    // 1. Broken images
    for (const img of document.querySelectorAll('img')) {
      if (!isVisible(img)) continue;
      if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) {
        issues.push({ kind: 'broken-image', src: img.getAttribute('src')?.slice(0, 100), alt: img.alt });
      }
    }

    // 2. Clipped / viewport-escaping interactive controls & dialogs
    const selectors =
      'button, [role="tab"], [role="menuitem"], select, [role="dialog"], .modal, .peek-panel, .library-modal';
    for (const el of document.querySelectorAll(selectors)) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      const label = (el.textContent || el.getAttribute('aria-label') || el.className || '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 60);

      let insideHorizontalScroller = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        const pst = getComputedStyle(p);
        if ((pst.overflowX === 'auto' || pst.overflowX === 'scroll') && p.scrollWidth > p.clientWidth + 2) {
          insideHorizontalScroller = true;
          break;
        }
      }
      if (!insideHorizontalScroller && (r.right > vw + 3 || r.left < -3)) {
        issues.push({
          kind: 'viewport-overflow-x',
          tag: el.tagName.toLowerCase(),
          label,
          rect: { left: Math.round(r.left), right: Math.round(r.right), vw },
        });
      }

      if (
        (el.tagName === 'BUTTON' || el.getAttribute('role') === 'tab') &&
        st.textOverflow !== 'ellipsis' &&
        st.overflowX === 'hidden' &&
        el.scrollWidth > el.clientWidth + 4
      ) {
        issues.push({
          kind: 'button-text-clipped-x',
          label,
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
        });
      }

      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const pst = getComputedStyle(p);
        if (pst.overflowX === 'hidden' || pst.overflowX === 'clip') {
          const pr = p.getBoundingClientRect();
          if (pr.width > 0 && (r.right > pr.right + 3 || r.left < pr.left - 3)) {
            issues.push({
              kind: 'clipped-by-parent',
              label,
              parentClass: (p.className || p.tagName).toString().slice(0, 50),
              elRect: { left: Math.round(r.left), right: Math.round(r.right) },
              parentRect: { left: Math.round(pr.left), right: Math.round(pr.right) },
            });
            break;
          }
        }
      }
    }

    // 3. Contrast audit on visible buttons, headings, badges, and menu items
    const parseRgba = (str) => {
      const m = str && str.match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\)/);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const composite = (fg, bg) => {
      const a = fg[3] + bg[3] * (1 - fg[3]);
      if (a <= 0) return [255, 255, 255, 0];
      return [
        (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
        (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
        (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
        a,
      ];
    };
    const effectiveBg = (el) => {
      const layers = [];
      for (let cur = el; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
        const c = parseRgba(getComputedStyle(cur).backgroundColor);
        if (c && c[3] > 0) {
          layers.push(c);
          if (c[3] >= 0.99) break;
        }
      }
      let base =
        document.documentElement.dataset.theme &&
        ['black', 'space', 'midnight', 'sage'].includes(document.documentElement.dataset.theme)
          ? [20, 23, 36, 1]
          : [255, 255, 255, 1];
      for (let i = layers.length - 1; i >= 0; i--) base = composite(layers[i], base);
      return base;
    };
    const lum = ([r, g, b]) => {
      const ch = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const contrast = (c1, c2) => {
      const l1 = lum(c1);
      const l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const el of document.querySelectorAll(
      'button:not(:disabled), h1, h2, h3, [role="tab"], [role="menuitem"], .badge',
    )) {
      if (!isVisible(el)) continue;
      const directText = [...el.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent.trim())
        .join(' ')
        .trim();
      if (!directText) continue;
      const fgRaw = parseRgba(getComputedStyle(el).color);
      if (!fgRaw || fgRaw[3] < 0.25) continue;
      const bg = effectiveBg(el);
      const fg = composite(fgRaw, bg);
      const ratio = contrast(fg, bg);
      if (ratio < 2.8) {
        issues.push({
          kind: 'low-contrast',
          text: directText.slice(0, 40),
          className: (el.className || '').toString().slice(0, 50),
          ratio: +ratio.toFixed(2),
          fg: fg.slice(0, 3).map(Math.round),
          bg: bg.slice(0, 3).map(Math.round),
        });
      }
    }

    // 4. Language leak check on UI controls
    if (opts.expectedLang === 'zh-CN') {
      const allowEn =
        /^(PDF|EPUB|DOCX|OPML|Anki|APKG|TSV|CSV|JSON|HTML|Markdown|MD|PY|PNG|ZIP|SSH|URL|ID|AI|OK|Fast|Claude|Codex|Cline|OpenCode|Kilo|Pi|Aexus|Aexus Bot|Saber|Secretary|Kali Linux|Ubuntu|Library|Message|Mission|MB|KB|GB|B|\d+.*|[⌘⇧⌥⌃A-Z0-9\s+·/:-]+)$/i;
      for (const el of document.querySelectorAll('button, [role="tab"], [role="menuitem"], th, label')) {
        if (!isVisible(el)) continue;
        if (el.closest('[data-entry-name], .bn-editor, .message-contact, .page-item')) continue;
        const txt = (el.textContent || '').trim().replace(/\s+/g, ' ');
        if (txt.length >= 4 && /^[A-Za-z][A-Za-z\s/&….-]{3,}$/.test(txt) && !allowEn.test(txt)) {
          issues.push({
            kind: 'untranslated-en-in-zh',
            text: txt.slice(0, 50),
            className: (el.className || '').toString().slice(0, 50),
          });
        }
      }
    } else if (opts.expectedLang === 'en') {
      for (const el of document.querySelectorAll(
        'button, [role="tab"], [role="menuitem"], th, label, input[placeholder]',
      )) {
        if (!isVisible(el)) continue;
        if (
          el.closest(
            '[data-entry-name], .bn-editor, .message-contact, .page-item, .library-breadcrumbs, .library-page-header',
          )
        )
          continue;
        const txt = ((el.textContent || '') + ' ' + (el.getAttribute('placeholder') || '')).trim();
        if (
          /[\u4e00-\u9fff]{2,}/.test(txt) &&
          !/科研工作者|新闻观察员|图灵论文|产品路线图|每日|研发小组|读书笔记/.test(txt)
        ) {
          issues.push({
            kind: 'untranslated-zh-in-en',
            text: txt.replace(/\s+/g, ' ').slice(0, 50),
            className: (el.className || '').toString().slice(0, 50),
          });
        }
      }
    }

    return {
      step: opts.stepId,
      issueCount: issues.length,
      issues: issues.slice(0, 25),
    };
  }, { stepId, ...options });

  if (report.issues.length > 0) {
    findings.push(report);
  }
  return shotPath;
}

try {
  const emp1Ws = path.join(wsRoot, 'researcher');
  const emp2Ws = path.join(wsRoot, 'press-analyst');
  fs.mkdirSync(path.join(emp1Ws, 'papers'), { recursive: true });
  fs.mkdirSync(path.join(emp1Ws, 'deliverable'), { recursive: true });
  fs.mkdirSync(path.join(emp2Ws, 'press'), { recursive: true });

  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const pdf = await PDFDocument.create();
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const reg = await pdf.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= 4; p++) {
    const sheet = pdf.addPage([595.28, 841.89]);
    sheet.drawRectangle({ x: 0, y: 730, width: 595.28, height: 111.89, color: rgb(0.95, 0.96, 0.99) });
    sheet.drawText(`Computing Machinery and Intelligence - Section ${p}`, {
      x: 42,
      y: 785,
      size: 18,
      font: bold,
      color: rgb(0.1, 0.14, 0.24),
    });
    sheet.drawText(`Alan M. Turing (1950) · Mind Vol. 59 · Page ${p} of 4`, {
      x: 42,
      y: 758,
      size: 11,
      font: reg,
      color: rgb(0.3, 0.34, 0.42),
    });
    for (let l = 0; l < 24; l++) {
      sheet.drawText(
        `Paragraph ${p}.${l + 1}: We may hope that machines will eventually compete with men in all purely intellectual fields.`,
        {
          x: 42,
          y: 700 - l * 24,
          size: 10.5,
          font: reg,
          color: rgb(0.18, 0.2, 0.24),
        },
      );
    }
  }
  const pdfBytes = Buffer.from(await pdf.save());
  const secWs = path.join(wsRoot, 'secretary');
  fs.mkdirSync(secWs, { recursive: true });
  fs.writeFileSync(path.join(emp1Ws, 'computing-machinery.pdf'), pdfBytes);
  fs.writeFileSync(path.join(emp1Ws, 'papers', 'attention-is-all-you-need.pdf'), pdfBytes);
  fs.writeFileSync(path.join(emp1Ws, 'experiment_runner.py'), 'def run_trial():\n    return 42\n', 'utf8');
  fs.writeFileSync(
    path.join(emp1Ws, '读书笔记.md'),
    '# 图灵测试与智能边界\n\n## 核心论点\n- 模仿游戏（Imitation Game）替代了“机器能思考吗”的语义争论。\n- 学习机器（Learning Machines）通过奖惩迭代演化。\n',
  );
  fs.writeFileSync(
    path.join(emp2Ws, 'make_press.py'),
    '#!/usr/bin/env python3\n# 每日财经早报编译脚本\ndef compile_issue(items: list[str]) -> str:\n    return "\\n".join(f"- {item}" for item in items)\n',
  );

  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({
      revision: 0,
      sessions: [
        {
          id: 'secretary-1',
          title: 'Secretary',
          engine: 'claude',
          kind: 'worker',
          workspaceMode: 'local',
          avatar: 'fate-saber-chibi',
          color: '#4c7ef3',
          cwd: secWs,
          createdAt: Date.now() - 86400000 * 5,
          managementRole: 'secretary',
        },
        {
          id: 'researcher-1',
          title: '科研工作者',
          engine: 'claude',
          kind: 'worker',
          workspaceMode: 'local',
          avatar: 'fate-rin-chibi',
          color: '#e11d48',
          cwd: emp1Ws,
          createdAt: Date.now() - 86400000 * 3,
          managementRole: 'employee',
        },
        {
          id: 'press-1',
          title: '新闻观察员',
          engine: 'codex',
          kind: 'worker',
          workspaceMode: 'local',
          avatar: 'fate-gilgamesh-chibi',
          color: '#d97706',
          cwd: emp2Ws,
          createdAt: Date.now() - 86400000 * 2,
          managementRole: 'employee',
        },
      ],
      preferences: { theme: 'white', language: 'zh-CN' },
    }),
  );

  const application = process.env.AEXUS_BOT_TEST_APP;
  f = await fixtureCore({
    AEXUS_BOT_HOME: home,
    ...(application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {}),
    ...(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {}),
  });

  if (web) {
    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    });
    page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.on('pageerror', (e) => runtimeErrors.push(`pageerror: ${e.message}`));
    await page.goto('http://127.0.0.1:' + port);
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(home, 'control.token'), 'utf8').trim());
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click();
    await page.locator('.company-navigation').waitFor({ state: 'visible' });
    page.on('response', async (res) => {
      if (res.status() >= 400) {
        const reqBody = res.request().postData() || '';
        const resBody = await res.text().catch(() => '');
        runtimeErrors.push(`http ${res.status()}: ${res.url()} req=${reqBody.slice(0, 160)} res=${resBody.slice(0, 160)}`);
      }
    });
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('Failed to load resource')) {
        runtimeErrors.push(`console.error: ${m.text()}`);
      }
    });
  } else {
    await f.stop();
    const env = {
      ...f.env,
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_WIDTH: '1280',
      AEXUS_BOT_HEIGHT: '820',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [root],
      env,
    });
    page = await app.firstWindow();
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
      true,
      'Desktop window must remain hidden',
    );
    page.on('pageerror', (e) => runtimeErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') runtimeErrors.push(`console.error: ${m.text()}`);
    });
  }

  page.setDefaultTimeout(30000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('.company-navigation').waitFor({ state: 'visible' });
  await setViewport(1280, 820);

  // Seed a Study Set + cards + Mission database page so we inspect rich content too!
  await rpc('settings.set', { language: 'zh-CN', theme: 'white' });
  const openedDoc = await rpc('reader.open', { workspace: emp1Ws, path: 'computing-machinery.pdf' });
  const resolvedWs = openedDoc?.workspace || emp1Ws;
  const openedSessionId = openedDoc?.id || openedDoc?.sessionId;
  if (openedSessionId) await rpc('reader.close', { id: openedSessionId }).catch(() => {});
  if (openedDoc?.document?.id) {
    const createdSet = await rpc('reader.call', {
      workspace: resolvedWs,
      method: 'study.create',
      params: { title: '图灵论文精读' },
    });
    const setId = createdSet?.id || createdSet?.setId;
    let rev = createdSet?.revision || 1;
    if (setId) {
      const added = await rpc('reader.call', {
        workspace: resolvedWs,
        method: 'study.documents.add',
        params: { setId, expectedRevision: rev, paths: ['computing-machinery.pdf'] },
      }).catch(() => null);
      rev = added?.revision || rev;
      await rpc('reader.call', {
        workspace: resolvedWs,
        method: 'study.note.create',
        params: {
          setId,
          expectedRevision: rev,
          title: '模仿游戏（Imitation Game）',
          text: '以问答对话实验替代“机器能否思考”的定义争论，并支持 {{c1::学习机器}} 闪卡复习。',
          color: 'yellow',
        },
      }).catch(() => {});
    }
  }

  // === JOURNEY 0: Real-animation startup glider alignment (custom category order + Private selected + Alt+Arrow reorder + language switch) ===
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await rpc('settings.set', { language: 'en', theme: 'white' });
  await rpc('messenger.reorder', {
    scope: 'categories',
    order: ['type:private', 'type:outsource', 'type:groups', 'type:channels'],
  });
  await page.locator('.company-navigation .messages-view-trigger').click();
  await expect(page.locator('.message-sidebar')).toBeVisible();
  await page.locator('.message-category-chip[data-sort-key="type:private"] .message-category-select').click();
  await expect(page.locator('.message-category-chip[data-sort-key="type:private"]')).toHaveAttribute('data-selected', 'true');

  const assertGliderAligned = async (context) => {
    await expect
      .poll(
        async () =>
          page.locator('.message-category-tabs').evaluate((tabs) => {
            const glider = tabs.querySelector('.message-selection-glider');
            const selected = tabs.querySelector('.message-category-chip[data-selected="true"]');
            if (!glider || !selected || glider.hidden) return { ok: false, reason: 'missing' };
            const g = glider.getBoundingClientRect();
            const s = selected.getBoundingClientRect();
            const dx = Math.abs(g.left - s.left);
            const dy = Math.abs(g.top - s.top);
            const dw = Math.abs(g.width - s.width);
            const dh = Math.abs(g.height - s.height);
            return { ok: dx < 1.5 && dy < 1.5 && dw < 1.5 && dh < 1.5, dx, dy, dw, dh, g, s };
          }),
        { timeout: 3000, message: `Category selection glider misaligned (${context})` },
      )
      .toMatchObject({ ok: true });
  };

  // Cold reload with persisted custom category order + persisted Private selection + real animations enabled!
  await page.reload();
  await page.locator('.message-sidebar').waitFor({ state: 'visible' });
  await expect(page.locator('.message-category-chip[data-sort-key="type:private"]')).toHaveAttribute('data-selected', 'true');
  await page.waitForTimeout(350);
  await assertGliderAligned('cold-reload-custom-order-en');
  await auditScreen('00-startup-custom-category-glider-en', { expectedLang: 'en' });

  // Reorder selected category chip via Alt+ArrowRight while animations are enabled!
  const privateSelectBtn = page.locator('.message-category-chip[data-sort-key="type:private"] .message-category-select');
  await privateSelectBtn.focus();
  await page.keyboard.press('Alt+ArrowRight');
  await page.waitForTimeout(350);
  await assertGliderAligned('after-alt-arrow-reorder');

  // Switch language en -> zh-CN -> en while Private is selected (sibling widths change dramatically!)
  await rpc('settings.set', { language: 'zh-CN', theme: 'white' });
  await page.waitForTimeout(300);
  await assertGliderAligned('after-switch-to-zh-CN');

  // Switch to Library and back to Message (MessageView hidden -> revealed)
  await page.locator('.company-navigation .library-view-trigger').click();
  await page.locator('.library-view').waitFor({ state: 'visible' });
  await page.locator('.company-navigation .messages-view-trigger').click();
  await page.locator('.message-sidebar').waitFor({ state: 'visible' });
  await page.waitForTimeout(300);
  await assertGliderAligned('after-library-roundtrip');

  // Reset to All + default order and continue reduced-motion journey audit
  await page.locator('.message-category-all').click();
  await rpc('messenger.reorder', { scope: 'categories', order: null }).catch(() => {});
  await page.emulateMedia({ reducedMotion: 'reduce' });

  // === JOURNEY 1: Messages (zh-CN, Light & Dark, menus & search) ===
  await page.locator('.company-navigation .messages-view-trigger').click();
  await expect(page.locator('.message-sidebar')).toBeVisible();
  await auditScreen('01-messages-zh-light', { expectedLang: 'zh-CN' });

  const msgOptBtn = page.locator('.message-directory-settings');
  if (await msgOptBtn.isVisible()) {
    await msgOptBtn.click();
    await auditScreen('02-messages-options-menu-zh', { expectedLang: 'zh-CN' });
    await page.keyboard.press('Escape');
  }

  // === JOURNEY 2: Settings Modal + Custom Wallpaper Preservation ===
  const gearBtn = page.locator('.company-header button').filter({ hasNot: page.locator('.app-view-button') }).first();
  if (await gearBtn.isVisible()) {
    await gearBtn.click();
    const settingsMenuItem = page.getByRole('menuitem', { name: /^(Settings|设置)$/ }).first();
    if (await settingsMenuItem.isVisible().catch(() => false)) {
      await settingsMenuItem.click();
    }
    await page.locator('.view-preferences-panel').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(200);
    await auditScreen('03-settings-modal-zh-light', { expectedLang: 'zh-CN' });
    // Verify changing Messages color scheme preserves custom wallpaper palette!
    await rpc('settings.set', {
      messageWallpaper: { palette: 'custom', colors: ['#123456', '#654321'], rotation: 45 },
    });
    const blackPreset = page.locator('.view-preferences-panel [data-theme-option="black"]');
    if (await blackPreset.isVisible()) {
      await blackPreset.click();
      await page.waitForTimeout(200);
      const afterPrefs = await rpc('settings.get');
      assert.equal(
        afterPrefs?.messageWallpaper?.palette,
        'custom',
        'Changing Messages color scheme must NOT overwrite custom wallpaper palette',
      );
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
  }

  // Switch ALL views to true Dark ('black') theme!
  await rpc('settings.set', {
    language: 'zh-CN',
    theme: 'black',
    viewAppearance: {
      library: { theme: 'black', themeColor: '#1e293b' },
      messages: { theme: 'black', themeColor: '#1e293b' },
      plan: { theme: 'black', themeColor: '#1e293b' },
    },
  });
  await page.waitForTimeout(250);
  await auditScreen('04-messages-zh-midnight-dark', { expectedLang: 'zh-CN' });

  // === JOURNEY 3: Library Shelf, Folder Navigation, Back/Forward, Inspector Auto-Save, Super Search, Study Studio ===
  await page.locator('.company-navigation .library-view-trigger').click();
  await page.locator('.library-view').waitFor({ state: 'visible' });
  await expect(page.locator('.library-view')).toHaveAttribute('data-tone', 'dark');
  await auditScreen('05-library-root-zh-midnight', { expectedLang: 'zh-CN' });

  // Open employee folder "科研工作者"
  const empFolder = page.locator('.library-nav-item, .library-folder-card').filter({ hasText: '科研工作者' }).first();
  await empFolder.click();
  await page.waitForTimeout(350);
  await auditScreen('06-library-folder-grid-zh-midnight', { expectedLang: 'zh-CN' });

  // Verify Back / Forward round-trip works cleanly without ping-ponging
  const shelfBackBtn = page.locator('.library-view button[data-shelf-back="true"]');
  const shelfFwdBtn = page.locator('.library-view button[data-shelf-forward="true"]');
  await shelfBackBtn.click();
  await expect(shelfFwdBtn).toBeEnabled();
  await shelfFwdBtn.click();
  await page.waitForTimeout(250);

  // Switch to List view in Dark mode
  const listToggle = page.locator('.library-view button[aria-label*="列表"], .library-view button[aria-label*="List"]').first();
  if (await listToggle.isVisible()) {
    await listToggle.click();
    await auditScreen('07-library-folder-list-zh-midnight', { expectedLang: 'zh-CN' });
  }
  const gridToggle = page.locator('.library-view button[aria-label*="网格"], .library-view button[aria-label*="Grid"]').first();
  if (await gridToggle.isVisible()) await gridToggle.click();

  // Test FileWorkspace inspector auto-save on a Python file (.py opens in FileWorkspace!)
  const pyCard = page.locator('.library-file-card[data-entry-name="experiment_runner.py"]');
  await expect(pyCard).toBeVisible();
  await pyCard.click();
  const editorArea = page.locator('.library-inspect-shell textarea');
  await editorArea.waitFor({ state: 'visible', timeout: 8000 });
  await expect(editorArea).toHaveValue('def run_trial():\n    return 42\n');
  await editorArea.fill('def run_trial():\n    return 99\n');
  // Click "返回目录" immediately without clicking Save!
  await page.locator('.library-inspect-shell .library-shelf-topbar button').first().click();
  await expect(page.locator('.library-inspect-shell')).toHaveCount(0);
  await expect
    .poll(() => fs.readFileSync(path.join(emp1Ws, 'experiment_runner.py'), 'utf8'), { timeout: 5000 })
    .toBe('def run_trial():\n    return 99\n');

  // Type into Super Search in zh-CN: verify Chinese localized subtitles (zero raw "Employee Workspaces" leak!)
  const searchInput = page.locator('.library-view input[data-library-omnibox="true"]').first();
  if (await searchInput.isVisible()) {
    await searchInput.fill('computing');
    await page.locator('.library-search-hit').first().waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(250);
    const searchBodyText = await page.locator('.library-search-results').innerText();
    assert.ok(
      !searchBodyText.includes('Employee Workspaces'),
      `Super Search in zh-CN must localize domain prefixes, got: ${searchBodyText}`,
    );
    assert.ok(
      searchBodyText.includes('员工工作空间'),
      `Super Search in zh-CN must display "员工工作空间", got: ${searchBodyText}`,
    );
    await auditScreen('08-library-super-search-zh-midnight', { expectedLang: 'zh-CN' });
    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await searchInput.press('Escape');
  }

  // Open PDF in NativeStudyStudio (Dark mode!) — bound Study Set "图灵论文精读" MUST auto-open!
  const pdfCard = page.locator('.library-file-card[data-entry-name="computing-machinery.pdf"]');
  if (await pdfCard.isVisible()) {
    await pdfCard.click();
    await page.locator('.library-studio-root').first().waitFor({ state: 'visible' });
    await page.waitForTimeout(800);
    // Verify "图灵论文精读" auto-opened (card "模仿游戏" visible without manual Study Set selection!)
    await expect(page.locator('.library-studio-map')).toContainText('模仿游戏');
    await auditScreen('09-study-studio-split-zh-midnight', { expectedLang: 'zh-CN' });

    // Toggle layout modes (Split -> MindMap -> Reader -> Split) and assert both panes stay mounted!
    const modeButtons = page.locator('.library-studio-topbar .library-studio-seg button');
    if ((await modeButtons.count()) >= 3) {
      await modeButtons.nth(2).click(); // Full MindMap
      assert.equal(await page.locator('.library-studio-doc').count(), 1, 'Document pane must stay mounted in Map mode');
      await modeButtons.nth(0).click(); // Reader only
      assert.equal(await page.locator('.library-studio-map').count(), 1, 'MindMap pane must stay mounted in Reader mode');
      await modeButtons.nth(1).click(); // Back to Split
    }

    for (const [subName, slug] of [
      [/大纲|Outline/, '10-study-outline-zh-midnight'],
      [/卡片列表|卡片|Cards/, '11-study-cards-zh-midnight'],
      [/闪卡复习|复习|Review/, '12-study-review-zh-midnight'],
    ]) {
      const tab = page.locator('.library-studio-map button').filter({ hasText: subName }).first();
      if (await tab.isVisible()) {
        await tab.click();
        await page.waitForTimeout(250);
        await auditScreen(slug, { expectedLang: 'zh-CN' });
      }
    }

    const backBtn = page.locator('.library-studio-topbar button').first();
    await backBtn.click();
    await page.waitForTimeout(250);
    await auditScreen('13-library-after-studio-back', { expectedLang: 'zh-CN' });
  }

  // === JOURNEY 4: Mission Notebook (Dark & Light, Search, Page Menu, Database, Narrow Window) ===
  await page.locator('.company-navigation .plan-view-trigger').click();
  await page.locator('.mission-workspace').waitFor({ state: 'visible' });
  await expect(page.locator('.mission-workspace')).toHaveAttribute('data-tone', 'dark');
  await page.waitForTimeout(500);
  await auditScreen('14-mission-zh-midnight', { expectedLang: 'zh-CN' });

  // Create a multi-view task database page via real user Quick Action button in Dark Mode!
  const newTaskPageBtn = page
    .locator('.mission-workspace .mission-quick-actions button')
    .filter({ hasText: /New Multi-View Task Page|新建多视图任务页/ })
    .first();
  if (await newTaskPageBtn.isVisible()) {
    await newTaskPageBtn.click();
    await page.locator('.mission-workspace .inline-database').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  }
  await page.waitForTimeout(400);
  await auditScreen('15-mission-inline-db-zh-midnight', { expectedLang: 'zh-CN' });

  // Switch database view tabs (Board / Calendar) in Dark Mode to inspect tags & calendar events!
  for (const [tabPattern, slug] of [
    [/状态看板|Status Board/, '15b-mission-db-board-zh-midnight'],
    [/排期日历|Calendar/, '15c-mission-db-calendar-zh-midnight'],
  ]) {
    const dbTab = page.locator('.mission-workspace .inline-database [data-view-id]').filter({ hasText: tabPattern }).first();
    if (await dbTab.isVisible()) {
      await dbTab.click();
      await page.waitForTimeout(250);
      await auditScreen(slug, { expectedLang: 'zh-CN' });
    }
  }

  // Open Page Menu (...) in Mission main-pane topbar (NOT hidden sidebar hover button!), then press Cmd+K to verify PageMenu auto-closes!
  const moreBtn = page
    .locator('.mission-workspace .main-pane button[aria-label*="更多"], .mission-workspace .main-pane button[aria-label*="More"]')
    .first();
  if (await moreBtn.isVisible()) {
    await moreBtn.click();
    await page.waitForTimeout(200);
    await auditScreen('16-mission-page-menu-zh-midnight', { expectedLang: 'zh-CN' });
    // Press Cmd+K while PageMenu is open -> Search modal opens AND PageMenu closes so it never covers Search!
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await page.locator('.mission-workspace .search-modal').waitFor({ state: 'visible', timeout: 5000 });
    await expect(page.locator('.mission-workspace .popover-layer')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('.mission-workspace .modal-overlay')).toHaveCount(0);
  }

  // Switch to English + Light theme + Narrow Viewport (960x720)
  await rpc('settings.set', {
    language: 'en',
    theme: 'white',
    viewAppearance: {
      library: { theme: 'white', themeColor: '#eef2f6' },
      messages: { theme: 'white', themeColor: '#eef2f6' },
      plan: { theme: 'white', themeColor: '#eef2f6' },
    },
  });
  await setViewport(960, 720);
  await page.waitForTimeout(250);
  await auditScreen('17-mission-en-light-960x720', { expectedLang: 'en' });

  await page.locator('.company-navigation .library-view-trigger').click();
  await page.waitForTimeout(250);
  await auditScreen('18-library-en-light-960x720', { expectedLang: 'en' });

  await page.locator('.company-navigation .messages-view-trigger').click();
  await page.waitForTimeout(250);
  await auditScreen('19-messages-en-light-960x720', { expectedLang: 'en' });

  console.log('UX_SIM_OUT=' + outDir);
  console.log('RUNTIME_ERRORS=' + JSON.stringify(runtimeErrors, null, 2));
  console.log('UX_FINDINGS=' + JSON.stringify(findings, null, 2));
  assert.equal(runtimeErrors.length, 0, `Unexpected runtime errors: ${runtimeErrors.join('; ')}`);
  const brokenImages = findings.filter((f) => f.kind === 'broken-image');
  assert.equal(brokenImages.length, 0, `Unexpected broken images: ${JSON.stringify(brokenImages)}`);
} finally {
  if (app) {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer();
      })
      .catch(() => {});
    await app.close().catch(() => {});
  }
  await browser?.close().catch(() => {});
  await f?.stop().catch(() => {});
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(wsRoot, { recursive: true, force: true });
}
