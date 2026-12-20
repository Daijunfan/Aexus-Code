// Seat 26 — Renderer Library Workbench & Root Virtualization regression suite:
// 1. Structural & contract verification:
//    - LibraryView.tsx removes legacy `store?: Store` prop & fallback branches (uses appStore selectors).
//    - Dead `LibraryListVirtualHint` / `LibraryGridVirtualHint` types & unused `Virtualizer` imports removed.
//    - Decomposed Library workbench modules (`useLibraryQuery.ts`, `LibraryFileInspector.tsx`,
//      `LibraryShelfStage.tsx`, `LibraryQuickLookModal.tsx` and extracted submodules) stay <= 750 LOC.
// 2. Root virtualization (`mode === 'root'`) with >150 root cards across sections in both Grid & List modes:
//    - Rendered DOM card/row count stays strictly bounded (`<< 150`).
//    - Scroll spacers update cleanly on scroll and keyboard navigation (`ArrowDown` / `End` / `Home`)
//      scrolls unmounted virtualized items into view and focuses them.
// 3. Subfolder virtualization (`mode === 'subfolder'`) with >300 files in both Grid & List modes,
//    dynamic variable-height row measurement without row overlap, and Quick Look -> File Inspector round-trip.
// Runs in both isolated hidden-window Electron (`AEXUS_BOT_HIDDEN=1`, zero visible windows) and `--web` headless Chromium.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { _electron as electron, chromium, expect } from '@playwright/test';
import { desktopExecutable } from './fixtures/desktop-app.mjs';
import { fixtureCore } from './fixtures/headless-core.mjs';

const root = process.cwd();
const require = createRequire(import.meta.url);
const web = process.argv.includes('--web');
const mode = web ? 'web' : 'desktop';

const GRID_VIEW = /^(Grid view|网格视图)$/;
const LIST_VIEW = /^(List view|列表视图)$/;

function countLines(relPath) {
  const full = path.join(root, relPath);
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`);
  return fs.readFileSync(full, 'utf8').split(/\r?\n/).length;
}

// ---- Phase 1: Deterministic structural & contract checks (fast, runs before browser/Electron) ----
{
  const libraryViewSrc = fs.readFileSync(
    path.join(root, 'src/renderer/src/components/LibraryView.tsx'),
    'utf8',
  );
  assert.ok(
    !/\bstore\s*\?:/.test(libraryViewSrc) && !/\bstore\?\./.test(libraryViewSrc),
    'LibraryView.tsx must not accept or fall back to legacy `store?: Store` prop',
  );
  assert.ok(
    libraryViewSrc.includes('usePreferencesSlice') && libraryViewSrc.includes('useEmployeesMap'),
    'LibraryView.tsx must consume usePreferencesSlice() and useEmployeesMap() selectors',
  );

  const listTableSrc = fs.readFileSync(
    path.join(root, 'src/renderer/src/library/LibraryListTable.tsx'),
    'utf8',
  );
  const shelfGridSrc = fs.readFileSync(
    path.join(root, 'src/renderer/src/library/LibraryShelfGrid.tsx'),
    'utf8',
  );
  assert.ok(
    !listTableSrc.includes('LibraryListVirtualHint') && !listTableSrc.includes('Virtualizer'),
    'LibraryListTable.tsx must not export dead LibraryListVirtualHint or unused Virtualizer import',
  );
  assert.ok(
    !shelfGridSrc.includes('LibraryGridVirtualHint') && !shelfGridSrc.includes('Virtualizer'),
    'LibraryShelfGrid.tsx must not export dead LibraryGridVirtualHint or unused Virtualizer import',
  );

  const locBudgets = [
    ['src/renderer/src/components/LibraryView.tsx', 750],
    ['src/renderer/src/library/useLibraryQuery.ts', 500],
    ['src/renderer/src/library/useLibraryCatalogQuery.ts', 750],
    ['src/renderer/src/library/useLibraryFolderQuery.ts', 750],
    ['src/renderer/src/library/LibraryFileInspector.tsx', 550],
    ['src/renderer/src/library/LibraryFilePreviewBody.tsx', 750],
    ['src/renderer/src/library/LibraryShelfStage.tsx', 550],
    ['src/renderer/src/library/LibraryShelfToolbar.tsx', 750],
    ['src/renderer/src/library/LibraryShelfEmptyState.tsx', 750],
    ['src/renderer/src/library/LibraryQuickLookModal.tsx', 600],
    ['src/renderer/src/library/LibraryQuickLookSidebar.tsx', 750],
    ['src/renderer/src/library/useLibraryWindow.ts', 750],
    ['src/renderer/src/library/useShelfNavigation.ts', 750],
  ];
  for (const [relPath, maxLoc] of locBudgets) {
    const loc = countLines(relPath);
    assert.ok(loc <= maxLoc, `${relPath} has ${loc} LOC, exceeding budget <= ${maxLoc}`);
  }
  console.log(`PASS ${mode}: Structural checks (store prop removed, dead VirtualHint types removed, all monoliths <= budget)`);
}

// ---- Phase 2: End-to-end UI virtualization, dynamic row height & keyboard navigation ----
const probe = net.createServer();
await new Promise((r) => probe.listen(0, '127.0.0.1', r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));

let f;
let app;
let browser;
let page;
const errors = [];

async function assertNoRowOverlap(rowLocator, label) {
  const check = await rowLocator.evaluateAll((rows) => {
    const rects = rows.map((tr, i) => {
      const r = tr.getBoundingClientRect();
      return {
        i,
        id: tr.getAttribute('data-nav-id'),
        dataIndex: Number(tr.getAttribute('data-index')),
        top: r.top,
        bottom: r.bottom,
        height: r.height,
      };
    });
    const overlaps = [];
    let nonMonotonic = false;
    for (let i = 1; i < rects.length; i += 1) {
      if (rects[i - 1].bottom > rects[i].top + 0.75) {
        overlaps.push({ prev: rects[i - 1], curr: rects[i] });
      }
      if (
        Number.isFinite(rects[i - 1].dataIndex) &&
        Number.isFinite(rects[i].dataIndex) &&
        rects[i].dataIndex <= rects[i - 1].dataIndex
      ) {
        nonMonotonic = true;
      }
    }
    return {
      count: rects.length,
      heights: rects.map((r) => Math.round(r.height)),
      overlaps,
      nonMonotonic,
    };
  });
  assert.ok(check.count > 0, `${label}: expected rendered rows`);
  assert.equal(
    check.overlaps.length,
    0,
    `${label}: variable-height rows overlapped: ${JSON.stringify(check.overlaps)}`,
  );
  assert.equal(check.nonMonotonic, false, `${label}: data-index must increase strictly`);
  return check;
}

try {
  const application = process.env.AEXUS_BOT_TEST_APP;
  f = await fixtureCore({
    ...(application
      ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') }
      : {}),
    ...(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {}),
  });

  const core = async (cmd, args = {}) => {
    const r = await f.request(null, cmd, args);
    assert.ok(r.ok, `${cmd}: ${r.error}`);
    return r.data;
  };
  await core('settings.set', { language: 'en' });

  // Seed multi-section root items: 2 employees, 2 groups, 1 channel, + 155 Cloud Hosts (>160 root cards total!)
  const alpha = await f.create('Library V-Agent Alpha', 'Seat 26 Alpha');
  const beta = await f.create('Library V-Agent Beta', 'Seat 26 Beta');
  const grp1 = await core('chat.create', { name: 'Seat 26 Core Group', members: [alpha.id, beta.id] });
  await core('conversation.workspace', { conversation: `group:${grp1.id}` });
  await core('channel.source-add', {
    plugin: 'telegram',
    name: 'Seat26Feed',
    locator: 'https://t.me/seat26feed',
  });

  const HOST_COUNT = 155;
  for (let i = 0; i < HOST_COUNT; i += 1) {
    const padded = String(i + 1).padStart(3, '0');
    await core('host.create', {
      name: `Cluster Node ${padded}`,
      host: `10.26.0.${(i % 250) + 1}`,
      port: 22,
      username: 'ubuntu',
      os: i % 3 === 0 ? 'macos' : 'linux',
      distribution: i % 3 === 0 ? undefined : 'ubuntu',
      defaultDirectory: `/srv/node-${padded}`,
    });
  }

  // Seed >300 files inside Shared Workspace for subfolder virtualization + Quick Look / File Inspector checks
  const SUBFOLDER_FILE_COUNT = 320;
  fs.mkdirSync(f.env.AEXUS_BOT_SHARED_DIR, { recursive: true });
  for (let i = 0; i < SUBFOLDER_FILE_COUNT; i += 1) {
    const padded = String(i + 1).padStart(3, '0');
    fs.writeFileSync(
      path.join(f.env.AEXUS_BOT_SHARED_DIR, `dataset-shard-${padded}.md`),
      `# Dataset Shard ${padded}\n\nSEAT26_SHARD_CONTENT_${padded}\n`,
      'utf8',
    );
  }

  if (web) {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.AGENTS_BROWSER_CHANNEL
        ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
        : process.platform === 'darwin'
          ? { channel: 'chrome' }
          : {}),
    });
    page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    await page.goto(`http://127.0.0.1:${port}`);
    await page
      .locator('.web-login input')
      .fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim());
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click();
  } else {
    await f.stop();
    const env = {
      ...f.env,
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_WIDTH: '1360',
      AEXUS_BOT_HEIGHT: '900',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.AEXUS_BOT_HEADLESS;
    app = await electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [root],
      env,
    });
    page = await app.firstWindow();
    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({
        visible: w.isVisible(),
        focused: w.isFocused(),
      })),
    );
    assert.ok(
      windows.every((w) => !w.visible && !w.focused),
      `Desktop windows must remain hidden and unfocused: ${JSON.stringify(windows)}`,
    );
  }

  page.setDefaultTimeout(30000);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.company-header')).toBeVisible({ timeout: 25000 });

  const rpc = (cmd, args = {}) =>
    page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args });

  // Open Library workbench inside Settings -> Library tab
  await expect
    .poll(() =>
      rpc('view.open', { kind: 'settings', settings: 'library', librarySection: 'files' }).then(
        () => true,
        () => false,
      ),
    )
    .toBe(true);

  const shelf = page.locator('section.library-view');
  await expect(shelf).toBeVisible({ timeout: 15000 });

  // Ensure Grid mode is active at root ('All Spaces')
  const gridToggle = shelf.getByRole('button', { name: GRID_VIEW });
  const listToggle = shelf.getByRole('button', { name: LIST_VIEW });
  if ((await gridToggle.getAttribute('aria-pressed')) !== 'true') {
    await gridToggle.click();
  }

  // ---- 1. Root Grid Virtualization (`mode === 'root'`, >160 root cards across 4 sections) ----
  const rootGrid = shelf.locator('.library-shelf-grid.is-root-virtualized');
  await expect(rootGrid).toBeVisible({ timeout: 15000 });

  const initialRootGridCards = await rootGrid.locator('.library-folder-card').count();
  assert.ok(
    initialRootGridCards > 0 && initialRootGridCards < 75,
    `Root Grid must virtualize >160 cards to a bounded DOM window (<75), got ${initialRootGridCards}`,
  );

  const initialRootGridSpacers = await rootGrid
    .locator('.library-grid-spacer')
    .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
  assert.equal(initialRootGridSpacers[0], 0, 'Initial top grid spacer at scrollTop=0 must be 0px');
  assert.ok(
    initialRootGridSpacers[1] > 1000,
    `Initial bottom grid spacer must reflect unmounted root rows (>1000px), got ${initialRootGridSpacers[1]}`,
  );

  // Scroll downward in `.library-shelf-scroll` and verify spacers + bounded DOM window update cleanly
  const shelfScroll = shelf.locator('.library-shelf-scroll');
  await shelfScroll.evaluate((el) => {
    el.scrollTop = 1800;
  });
  await expect
    .poll(async () =>
      rootGrid
        .locator('.library-grid-spacer')
        .first()
        .evaluate((el) => Math.round(el.getBoundingClientRect().height)),
    )
    .toBeGreaterThan(400);

  const midScrollRootGridCards = await rootGrid.locator('.library-folder-card').count();
  assert.ok(
    midScrollRootGridCards > 0 && midScrollRootGridCards < 85,
    `Mid-scroll Root Grid DOM card count must remain bounded (<85), got ${midScrollRootGridCards}`,
  );

  // Keyboard navigation (`End` -> `Home` -> `ArrowDown`) in Root Grid
  // Focus a visible card in the current viewport (not an offscreen top-overscan card)
  await rootGrid
    .locator('.library-folder-card')
    .nth(Math.floor(midScrollRootGridCards / 2))
    .evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('End');
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.getAttribute('data-nav-id') ?? ''),
    )
    .toMatch(/^(channel:|group:|host:|employee:|shared)/);
  const endScrollTopGrid = await shelfScroll.evaluate((el) => el.scrollTop);
  assert.ok(endScrollTopGrid > 1800, `Pressing End in Root Grid must scroll to end (got ${endScrollTopGrid})`);

  await page.keyboard.press('Home');
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.getAttribute('data-nav-id') ?? ''),
    )
    .toBe('host:local');
  await page.keyboard.press('ArrowDown');
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.getAttribute('data-nav-id') ?? ''),
    )
    .not.toBe('host:local');
  console.log(
    `PASS ${mode}: Root Grid virtualizes >160 cards (${initialRootGridCards} mounted), updates spacers, and supports ArrowDown/End/Home`,
  );

  // ---- 2. Root List Virtualization & Dynamic Variable-Height Measurement (`mode === 'root'`) ----
  await listToggle.click();
  const rootTable = shelf.locator('.library-list-table');
  await expect(rootTable).toBeVisible({ timeout: 10000 });
  const rootRows = rootTable.locator('tbody tr[data-nav-row="true"]');

  await expect.poll(() => rootRows.count()).toBeGreaterThan(5);
  const initialRootListCount = await rootRows.count();
  assert.ok(
    initialRootListCount < 55,
    `Root List must virtualize >160 cards to a bounded DOM window (<55), got ${initialRootListCount}`,
  );

  // Inject variable heights across rows to exercise per-row ResizeObserver / measureElement
  await page.addStyleTag({
    content: `
      #seat26-var-height-marker {}
      .library-view .library-list-table tbody tr[data-nav-row="true"][data-index$="2"] td,
      .library-view .library-list-table tbody tr[data-nav-row="true"][data-index$="7"] td {
        height: 84px !important;
      }
      .library-view .library-list-table tbody tr[data-nav-row="true"][data-index$="5"] td {
        height: 112px !important;
      }
    `,
  });

  const listScroll = shelf.locator('.library-list-scroll');
  const rootCheckTop = await assertNoRowOverlap(rootRows, 'Root List top variable-height');
  assert.ok(
    rootCheckTop.heights.some((h) => h >= 80) && rootCheckTop.heights.some((h) => h <= 50),
    `Expected mixed dynamic row heights in Root List, got ${JSON.stringify(rootCheckTop.heights)}`,
  );

  await listScroll.evaluate((el) => {
    el.scrollTop = 2200;
  });
  await expect
    .poll(() =>
      rootTable
        .locator('tbody tr.library-list-spacer')
        .first()
        .locator('td')
        .evaluate((el) => Math.round(el.getBoundingClientRect().height)),
    )
    .toBeGreaterThan(800);

  const midRootListCount = await rootRows.count();
  assert.ok(
    midRootListCount > 0 && midRootListCount < 55,
    `Mid-scroll Root List DOM row count must remain bounded (<55), got ${midRootListCount}`,
  );
  await assertNoRowOverlap(rootRows, 'Root List mid-scroll variable-height');

  // Keyboard navigation (`End` / `Home` / `ArrowDown`) in Root List
  await rootRows
    .nth(Math.floor(midRootListCount / 2))
    .evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('End');
  await expect
    .poll(() => listScroll.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(3000);
  const lastFocusedRootRow = await page.evaluate(
    () => document.activeElement?.getAttribute('data-nav-id') ?? '',
  );
  assert.ok(lastFocusedRootRow.startsWith('host:'), `Expected last root list row focused, got ${lastFocusedRootRow}`);

  await page.keyboard.press('Home');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-nav-id') ?? ''))
    .toBe('shared');
  console.log(
    `PASS ${mode}: Root List virtualizes >160 rows (${initialRootListCount} mounted) with dynamic variable-height measurement and zero row overlap`,
  );

  // ---- 3. Subfolder Virtualization (`mode === 'subfolder'`, 320 files in List & Grid + Quick Look/Inspector) ----
  // Press Enter on focused 'shared' row to drill into Shared Workspace (320 files)
  await page.keyboard.press('Enter');
  await expect(shelf.locator('.library-breadcrumbs')).toContainText(/Shared Workspace|团队共享空间/);

  const subRows = shelf.locator('.library-list-table tbody tr[data-nav-row="true"]');
  await expect.poll(() => subRows.count()).toBeGreaterThan(5);
  const subListCount = await subRows.count();
  assert.ok(
    subListCount < 55,
    `Subfolder List must virtualize 320 files to <55 rows, got ${subListCount}`,
  );

  await listScroll.evaluate((el) => {
    el.scrollTop = 4200;
  });
  await expect
    .poll(() =>
      shelf
        .locator('.library-list-table tbody tr.library-list-spacer')
        .first()
        .locator('td')
        .evaluate((el) => Math.round(el.getBoundingClientRect().height)),
    )
    .toBeGreaterThan(1500);
  await assertNoRowOverlap(subRows, 'Subfolder List mid-scroll variable-height');

  // Switch to Subfolder Grid mode and verify bounded `.library-file-card` count + keyboard End/Home + Quick Look -> File Inspector
  await gridToggle.click();
  const subGrid = shelf.locator('.library-shelf-grid.is-virtualized');
  await expect(subGrid).toBeVisible({ timeout: 10000 });
  const subCards = subGrid.locator('.library-file-card');
  await expect.poll(() => subCards.count()).toBeGreaterThan(5);
  const subGridCount = await subCards.count();
  assert.ok(
    subGridCount < 85,
    `Subfolder Grid must virtualize 320 files to <85 cards, got ${subGridCount}`,
  );

  await subCards
    .nth(Math.min(4, subGridCount - 1))
    .evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('End');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-entry-name') ?? ''))
    .toBe('dataset-shard-320.md');

  // Press Space on focused card to open decomposed LibraryQuickLookModal -> Enter to open decomposed LibraryFileInspector
  await page.keyboard.press(' ');
  const quickLook = page.locator('.quicklook-dialog');
  await expect(quickLook).toBeVisible({ timeout: 10000 });
  await expect(quickLook).toContainText('SEAT26_SHARD_CONTENT_320', { timeout: 10000 });

  await page.keyboard.press('Enter');
  await expect(quickLook).toHaveCount(0);
  const inspector = shelf.locator('.library-inspect-shell');
  await expect(inspector).toBeVisible({ timeout: 10000 });
  await expect(inspector).toContainText('Dataset Shard 320');

  // Switch Markdown inspector to Source mode, edit text, and click visible parent breadcrumb to verify dirty auto-save + up-navigation
  await inspector.locator('[data-inspector-md-toggle="true"]').click();
  const textarea = inspector.locator('textarea.library-code-textarea');
  await expect(textarea).toBeVisible({ timeout: 5000 });
  await textarea.fill('# Dataset Shard 320\n\nSEAT26_AUTOSAVED_ON_CRUMB_NAV\n');
  await inspector.locator('[data-inspector-crumb-index="1"]').click();
  await expect(inspector).toHaveCount(0);
  await expect(subGrid).toBeVisible({ timeout: 10000 });
  assert.match(
    fs.readFileSync(path.join(f.env.AEXUS_BOT_SHARED_DIR, 'dataset-shard-320.md'), 'utf8'),
    /SEAT26_AUTOSAVED_ON_CRUMB_NAV/,
    'Clicking parent breadcrumb in LibraryFileInspector must auto-save dirty edits to disk',
  );
  console.log(
    `PASS ${mode}: Subfolder List (${subListCount} rows) & Grid (${subGridCount} cards) virtualize 320 files + QuickLook -> FileInspector dirty auto-save & breadcrumb jump`,
  );

  if (app) {
    const finalWindows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({
        visible: w.isVisible(),
        focused: w.isFocused(),
      })),
    );
    assert.ok(
      finalWindows.every((w) => !w.visible && !w.focused),
      `Desktop windows must never become visible or focused: ${JSON.stringify(finalWindows)}`,
    );
  }

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('\n')}`);
  console.log(`ALL SEAT-26 LIBRARY VIRTUALIZATION & WORKBENCH CHECKS PASSED (${mode})`);
} finally {
  await browser?.close().catch(() => {});
  await app?.close().catch(() => {});
  await f?.close().catch(() => {});
}
