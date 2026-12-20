// Round 3 Seat 13 — Library Renderer Monolith Split regression suite:
// 1. LOC & Disjoint Submodule Audit: verifies LibrarySidebar.tsx, LibraryShelfItems.tsx,
//    LibraryFilePreviewBody.tsx and all 6 extracted library/*.tsx submodules exist and are <= 600 LOC
//    (and strictly within their per-file Seat 13 budgets).
// 2. Public Export & Zero-Back-Edge Contract Audit: verifies every public runtime & type export expected
//    by LibraryView.tsx, LibraryBulkActions.tsx, useLibraryQuery.ts, useLibraryNavigation.ts,
//    LibraryShelfGrid.tsx, LibraryListTable.tsx, and LibraryFileInspector.tsx is preserved, with zero
//    runtime edges from leaf submodules back to parent barrels.
// 3. Headless Chromium Component & Virtualization Attribute Harness: bundles and mounts LibrarySidebar,
//    RootFolderCardItem, RootFolderRowItem, SubfolderEntryCardItem, SubfolderEntryRowItem,
//    LibraryFileInspectorHeader, and LibraryFilePreviewBody; verifies markdown preview, text counters,
//    sidebar filtering/menus, virtualized data-index/data-nav-* attributes, double-click debounce,
//    virtualized >200-line code gutter, Tab indent, and Cmd/Ctrl+S shortcut with 0 page errors.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

const root = path.resolve(import.meta.dirname, '..');
const renderer = path.join(root, 'src/renderer/src');

function countLoc(relPath) {
  const full = path.join(root, relPath);
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`);
  const raw = fs.readFileSync(full, 'utf8');
  const parts = raw.split(/\r?\n/);
  return raw.endsWith('\n') ? parts.length - 1 : parts.length;
}

function collectExportedNames(relPath) {
  const full = path.join(root, relPath);
  const src = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const runtimeExports = new Set();
  const typeExports = new Set();

  for (const stmt of sf.statements) {
    const isExported =
      Array.isArray(stmt.modifiers) &&
      stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

    if (isExported) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        runtimeExports.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) runtimeExports.add(decl.name.text);
        }
      } else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
        typeExports.add(stmt.name.text);
      }
    }

    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const exportedName = el.name.text;
        if (stmt.isTypeOnly || el.isTypeOnly) {
          typeExports.add(exportedName);
        } else {
          runtimeExports.add(exportedName);
        }
      }
    }
  }
  return { runtimeExports, typeExports, allExports: new Set([...runtimeExports, ...typeExports]) };
}

function collectRelativeRuntimeImports(relPath) {
  const full = path.join(root, relPath);
  const src = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const targets = [];
  for (const stmt of sf.statements) {
    if (
      !(ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) ||
      !stmt.moduleSpecifier ||
      !ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      continue;
    }
    if (ts.isImportDeclaration(stmt)) {
      const c = stmt.importClause;
      if (
        c?.isTypeOnly ||
        (c &&
          !c.name &&
          c.namedBindings &&
          ts.isNamedImports(c.namedBindings) &&
          c.namedBindings.elements.length > 0 &&
          c.namedBindings.elements.every((e) => e.isTypeOnly))
      ) {
        continue;
      }
    } else if (
      stmt.isTypeOnly ||
      (stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.every((e) => e.isTypeOnly))
    ) {
      continue;
    }
    if (stmt.moduleSpecifier.text.startsWith('.')) {
      targets.push(stmt.moduleSpecifier.text);
    }
  }
  return targets;
}

// ---- Phase 1: LOC, Public Export Contract & Acyclic Submodule Direction ----
{
  const fileBudgets = [
    ['src/renderer/src/library/LibrarySidebar.tsx', 360],
    ['src/renderer/src/library/LibrarySidebarRows.tsx', 290],
    ['src/renderer/src/library/LibrarySidebarMenus.tsx', 180],
    ['src/renderer/src/library/LibraryShelfItems.tsx', 300],
    ['src/renderer/src/library/LibraryShelfActions.tsx', 290],
    ['src/renderer/src/library/LibrarySubfolderItems.tsx', 320],
    ['src/renderer/src/library/LibraryFilePreviewBody.tsx', 320],
    ['src/renderer/src/library/LibraryFilePreviewMarkdown.tsx', 200],
    ['src/renderer/src/library/LibraryFileInspectorHeader.tsx', 260],
  ];
  const locSummary = {};
  for (const [relPath, seatBudget] of fileBudgets) {
    const loc = countLoc(relPath);
    locSummary[path.basename(relPath)] = loc;
    assert.ok(loc <= 600, `${relPath} has ${loc} LOC (must be <= 600 global target)`);
    assert.ok(loc <= seatBudget, `${relPath} has ${loc} LOC (exceeds Seat 13 budget <= ${seatBudget})`);
  }
  console.log(`PASS [seat-r3-13] LOC budgets verified: ${JSON.stringify(locSummary)}`);

  const sidebarExports = collectExportedNames('src/renderer/src/library/LibrarySidebar.tsx');
  for (const sym of ['BuiltinLibraryCategoryId', 'ActiveLibraryCategoryId', 'LibrarySidebarProps', 'LibrarySidebar']) {
    assert.ok(sidebarExports.allExports.has(sym), `LibrarySidebar.tsx missing required export: ${sym}`);
  }

  const shelfItemsExports = collectExportedNames('src/renderer/src/library/LibraryShelfItems.tsx');
  for (const sym of [
    'INLINE_ACTIONS_STYLE',
    'ShelfCardActionsProps',
    'ShelfCardActions',
    'EntryActionsProps',
    'EntryActions',
    'RemoteHostChip',
    'RootFolderCardItem',
    'RootFolderRowItem',
    'SubfolderEntryCardItem',
    'SubfolderEntryRowItem',
  ]) {
    assert.ok(shelfItemsExports.allExports.has(sym), `LibraryShelfItems.tsx missing required export: ${sym}`);
  }

  const previewExports = collectExportedNames('src/renderer/src/library/LibraryFilePreviewBody.tsx');
  for (const sym of [
    'LoadedFile',
    'IMAGE_FILE_RE',
    'MARKDOWN_FILE_RE',
    'LARGE_TEXT_THRESHOLD',
    'countTextLines',
    'countTextWords',
    'fileExtensionBadge',
    'renderInspectorMarkdown',
    'LibraryFileInspectorHeader',
    'LibraryFilePreviewBody',
  ]) {
    assert.ok(previewExports.allExports.has(sym), `LibraryFilePreviewBody.tsx missing required export: ${sym}`);
  }

  // Ensure extracted leaf/child submodules never have runtime back-edges to parent modules
  for (const [subRel, forbiddenParent] of [
    ['src/renderer/src/library/LibrarySidebarRows.tsx', './LibrarySidebar'],
    ['src/renderer/src/library/LibrarySidebarMenus.tsx', './LibrarySidebar'],
    ['src/renderer/src/library/LibraryShelfActions.tsx', './LibraryShelfItems'],
    ['src/renderer/src/library/LibrarySubfolderItems.tsx', './LibraryShelfItems'],
    ['src/renderer/src/library/LibraryFilePreviewMarkdown.tsx', './LibraryFilePreviewBody'],
    ['src/renderer/src/library/LibraryFileInspectorHeader.tsx', './LibraryFilePreviewBody'],
  ]) {
    const runtimeImports = collectRelativeRuntimeImports(subRel);
    assert.ok(
      !runtimeImports.includes(forbiddenParent),
      `${subRel} must not have a runtime import back to ${forbiddenParent}`,
    );
  }
  console.log('PASS [seat-r3-13] Public exports & one-way submodule boundaries verified');
}

// ---- Phase 2: Esbuild Bundle + Headless Chromium Component & Virtualization Harness ----
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r3-13-'));
let browser;
try {
  const styles = [
    ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
  ]
    .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
    .join('\n');

  const harnessSource = `
    import React, { useRef, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { setInterfaceLanguage } from './i18n';
    import { LibrarySidebar } from './library/LibrarySidebar';
    import {
      INLINE_ACTIONS_STYLE,
      ShelfCardActions,
      EntryActions,
      RootFolderCardItem,
      RootFolderRowItem,
      SubfolderEntryCardItem,
      SubfolderEntryRowItem,
    } from './library/LibraryShelfItems';
    import {
      IMAGE_FILE_RE,
      MARKDOWN_FILE_RE,
      LARGE_TEXT_THRESHOLD,
      countTextLines,
      countTextWords,
      fileExtensionBadge,
      renderInspectorMarkdown,
      LibraryFileInspectorHeader,
      LibraryFilePreviewBody,
    } from './library/LibraryFilePreviewBody';
    ${styles}

    setInterfaceLanguage('en');

    window.__seat13Helpers = {
      INLINE_ACTIONS_STYLE,
      ShelfCardActions: Boolean(ShelfCardActions),
      EntryActions: Boolean(EntryActions),
      imageMatch: IMAGE_FILE_RE.test('diagram.webp') && !IMAGE_FILE_RE.test('notes.txt'),
      mdMatch: MARKDOWN_FILE_RE.test('README.markdown') && MARKDOWN_FILE_RE.test('doc.md'),
      largeThreshold: LARGE_TEXT_THRESHOLD,
      lineCount: countTextLines('alpha\\nbeta\\r\\ngamma\\rdelta'),
      wordCount: countTextWords('Hello 世界 42_test'),
      extBadge: fileExtensionBadge('architecture.md'),
      fallbackBadge: fileExtensionBadge('Makefile'),
    };

    const sampleHost = {
      id: 'host-1',
      name: 'GPU Cluster 01',
      host: '10.0.0.12',
      port: 22,
      username: 'ubuntu',
      os: 'linux',
      status: { connected: true },
    };

    const sampleCards = [
      {
        id: 'host:local',
        section: 'hosts',
        variety: 'host',
        title: 'This Mac',
        subtitle: 'macOS Local',
        isLocalHost: true,
        localHostOs: 'macos',
        count: 12,
      },
      {
        id: 'host:host-1',
        section: 'hosts',
        variety: 'host',
        title: 'GPU Cluster 01',
        subtitle: '10.0.0.12',
        host: sampleHost,
        count: 8,
      },
      {
        id: 'shared',
        section: 'workspaces',
        variety: 'shared',
        title: 'Shared Workspace',
        subtitle: 'Team files',
        count: 42,
      },
    ];

    const sampleEntry = {
      id: 'file:readme.md',
      name: 'readme.md',
      title: 'readme.md',
      kind: 'file',
      directory: false,
      bytes: 2048,
      modifiedAt: Date.now() - 60_000,
      storage: 'local',
      location: { asset: 'shared', path: 'readme.md' },
    };

    const initialMarkdown = [
      '# Architecture Guide',
      '',
      'Intro with **bold**, *italic*, \`inline_code\`, and [Site](https://example.com).',
      '',
      '> Quoted invariant line',
      '',
      '- Bullet one',
      '- Bullet two',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '\`\`\`ts',
      'const ok = true;',
      '\`\`\`',
      ...Array.from({ length: 180 }, (_, idx) => \`Line filler \${idx + 1}\`),
    ].join('\\n');

    function Harness() {
      const [activeCategoryId, setActiveCategoryId] = useState('all');
      const [selectedId, setSelectedId] = useState('host:local');
      const [markdownMode, setMarkdownMode] = useState('preview');
      const [softWrap, setSoftWrap] = useState(false);
      const [draft, setDraft] = useState(initialMarkdown);
      const [events, setEvents] = useState([]);
      const measuredIndicesRef = useRef([]);
      const lastFolderNavAtRef = useRef(0);
      const progressTrackRef = useRef(null);
      const progressFillRef = useRef(null);

      window.__seat13State = {
        getEvents: () => events,
        getMeasured: () => measuredIndicesRef.current,
        setLastNavNow: () => { lastFolderNavAtRef.current = performance.now(); },
        getDraft: () => draft,
      };

      const pushEvent = (ev) => setEvents((prev) => [...prev, ev]);
      const lines = countTextLines(draft);
      const words = countTextWords(draft);
      const target = {
        assetRoot: 'shared',
        initialFile: 'readme.md',
        title: 'readme.md',
        folderName: 'Shared Workspace',
      };

      return (
        <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', height: '860px' }}>
          <LibrarySidebar
            hasReturnTo={false}
            hasActiveSubView={false}
            currentFolderId={selectedId}
            allCards={sampleCards}
            savedClipCount={3}
            cloudHosts={[sampleHost]}
            employeesById={new Map()}
            overview={{ totalBytes: 1048576, totalFiles: 50, domains: [] }}
            storageSegments={[{ id: 'workspaces', pct: 65 }]}
            activeCategoryId={activeCategoryId}
            customCategories={[{ id: 'cat-starred', name: 'Starred Spaces', itemIds: ['shared'] }]}
            onSelectCategory={setActiveCategoryId}
            onCreateCategory={(ids) => pushEvent(\`createCat:\${(ids || []).join(',')}\`)}
            onEditCategory={(c) => pushEvent(\`editCat:\${c.id}\`)}
            onDeleteCategory={(id) => pushEvent(\`delCat:\${id}\`)}
            onToggleItemInCategory={(catId, itemId) => pushEvent(\`toggleCat:\${catId}:\${itemId}\`)}
            onBackToConversation={() => pushEvent('back')}
            onNavigateToFolder={(id) => { setSelectedId(id); pushEvent(\`nav:\${id}\`); }}
            onOpenAccess={() => pushEvent('access')}
            onOpenHostModal={() => pushEvent('addHost')}
            onEditHost={(h) => pushEvent(\`editHost:\${h.id}\`)}
            onHostPermissions={(h) => pushEvent(\`permHost:\${h.id}\`)}
            onOpenStorageModal={() => pushEvent('storage')}
          />

          <div style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 12, gap: 12 }}>
            <div id="shelf-cards" style={{ display: 'flex', gap: 12 }}>
              <RootFolderCardItem
                card={sampleCards[1]}
                virtualRowIndex={4}
                measureRef={(node) => { if (node) measuredIndicesRef.current.push('rootCard:4'); }}
                isSelected={selectedId === sampleCards[1].id}
                onSelect={setSelectedId}
                onOpen={(c) => pushEvent(\`openRootCard:\${c.id}\`)}
                onKeyDown={() => {}}
                onEditHost={(h) => pushEvent(\`cardEditHost:\${h.id}\`)}
                onHostPermissions={(h) => pushEvent(\`cardPermHost:\${h.id}\`)}
              />
              <SubfolderEntryCardItem
                entry={sampleEntry}
                index={0}
                virtualRowIndex={9}
                measureRef={(node) => { if (node) measuredIndicesRef.current.push('subCard:9'); }}
                isSelected={selectedId === sampleEntry.id}
                ownerEmp={null}
                remoteHostForChip={null}
                lastFolderNavAtRef={lastFolderNavAtRef}
                onSelect={setSelectedId}
                onOpenEntry={(e) => pushEvent(\`openSubCard:\${e.id}\`)}
                onQuickLookEntry={(e) => pushEvent(\`ql:\${e.id}\`)}
                onKeyDown={() => {}}
                onRenameEntry={(e) => pushEvent(\`rename:\${e.id}\`)}
                onTrashEntry={(e) => pushEvent(\`trash:\${e.id}\`)}
                showToast={() => {}}
              />
            </div>

            <table className="library-list-table">
              <tbody>
                <RootFolderRowItem
                  card={sampleCards[2]}
                  virtualRowIndex={2}
                  measureRef={(node) => { if (node) measuredIndicesRef.current.push('rootRow:2'); }}
                  isSelected={selectedId === sampleCards[2].id}
                  onSelect={setSelectedId}
                  onOpen={(c) => pushEvent(\`openRootRow:\${c.id}\`)}
                  onKeyDown={() => {}}
                  onEditHost={() => {}}
                  onHostPermissions={() => {}}
                />
                <SubfolderEntryRowItem
                  entry={sampleEntry}
                  index={0}
                  virtualRowIndex={11}
                  measureRef={(node) => { if (node) measuredIndicesRef.current.push('subRow:11'); }}
                  isSelected={false}
                  ownerEmp={null}
                  lastFolderNavAtRef={lastFolderNavAtRef}
                  onSelect={setSelectedId}
                  onOpenEntry={(e) => pushEvent(\`openSubRow:\${e.id}\`)}
                  onQuickLookEntry={() => {}}
                  onKeyDown={() => {}}
                  onRenameEntry={() => {}}
                  onTrashEntry={() => {}}
                  showToast={() => {}}
                />
              </tbody>
            </table>

            <div className="library-inspect-shell" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 320 }}>
              <LibraryFileInspectorHeader
                target={target}
                sidebarCollapsed={false}
                onToggleSidebar={() => pushEvent('toggleSidebar')}
                parentTrail={[{ id: 'root', label: 'Library' }, { id: 'shared', label: 'Shared Workspace' }]}
                parentFolderLabel="Shared Workspace"
                extBadge={fileExtensionBadge(target.initialFile)}
                canEditText={true}
                readOnly={false}
                saving={false}
                loading={false}
                dirty={draft !== initialMarkdown}
                stats={{ lines, words, chars: draft.length }}
                isMarkdown={true}
                markdownMode={markdownMode}
                softWrap={softWrap}
                isMacPlatform={true}
                showReveal={false}
                progressTrackRef={progressTrackRef}
                progressFillRef={progressFillRef}
                onBack={() => pushEvent('inspectorBack')}
                onSelectParentTrail={(idx) => pushEvent(\`crumb:\${idx}\`)}
                onToggleMarkdownMode={() => setMarkdownMode((m) => (m === 'preview' ? 'source' : 'preview'))}
                onToggleSoftWrap={() => setSoftWrap((w) => !w)}
                onReload={() => setDraft(initialMarkdown)}
                onSave={() => pushEvent('saveBtn')}
              />
              <div style={{ flex: 1, display: 'flex', minHeight: 240, overflow: 'hidden' }}>
                <LibraryFilePreviewBody
                  target={target}
                  doc={{ path: 'readme.md', content: initialMarkdown, bytes: initialMarkdown.length, binary: false }}
                  draft={draft}
                  lines={lines}
                  loading={false}
                  saving={false}
                  readOnly={false}
                  softWrap={softWrap}
                  isMarkdown={true}
                  markdownMode={markdownMode}
                  progressTrackRef={progressTrackRef}
                  progressFillRef={progressFillRef}
                  onDraftEdit={setDraft}
                  onSaveShortcut={() => pushEvent('saveShortcut')}
                />
              </div>
            </div>
          </div>
        </div>
      );
    }

    createRoot(document.getElementById('root')).render(<Harness />);
  `;

  const outfile = path.join(temp, 'harness.js');
  await build({
    stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  });

  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.route('https://seat-r3-13.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
    }),
  );
  await page.goto('https://seat-r3-13.test/');
  await page.evaluate(() => {
    window.agents = {
      mode: 'web',
      platform: 'macos',
      filePath: () => '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: () => () => {},
      call: async () => ({}),
    };
  });
  const cssOut = outfile.replace(/\.js$/, '.css');
  if (fs.existsSync(cssOut)) {
    await page.addStyleTag({ path: cssOut });
  }
  await page.addScriptTag({ path: outfile });

  // 1. Pure helper checks
  const helpers = await page.evaluate(() => window.__seat13Helpers);
  assert.equal(helpers.ShelfCardActions, true);
  assert.equal(helpers.EntryActions, true);
  assert.equal(helpers.imageMatch, true);
  assert.equal(helpers.mdMatch, true);
  assert.equal(helpers.largeThreshold, 50_000);
  assert.equal(helpers.lineCount, 4);
  assert.equal(helpers.wordCount, 4);
  assert.equal(helpers.extBadge, 'MD');
  assert.equal(helpers.fallbackBadge, 'FILE');

  // 2. Sidebar category bar, search filter, storage footer & context menus
  await expect(page.locator('[data-library-category-bar="true"]')).toBeVisible();
  await expect(page.locator('.library-contact-row')).toHaveCount(3);
  await expect(page.locator('[data-library-overview-trigger="true"]')).toContainText('50 files');

  // Filter sidebar
  const searchInput = page.locator('[data-library-sidebar-search="true"]');
  await searchInput.fill('GPU Cluster');
  await expect(page.locator('.library-contact-row')).toHaveCount(1);
  await page.locator('.library-sidebar-search-clear').click();
  await expect(page.locator('.library-contact-row')).toHaveCount(3);

  // Right-click custom category chip -> Edit category
  await page.locator('[data-library-custom-category="cat-starred"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Edit category' }).click();

  // Open row action menu on host row -> Host permissions
  await page.locator('.library-contact-wrap').nth(1).locator('.library-contact-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Host permissions' }).click();

  // 3. Virtualized DOM attributes & measureRef + double-click debounce on ShelfItems
  await expect(page.locator('[data-nav-card="true"][data-nav-id="host:host-1"]')).toHaveAttribute('data-index', '4');
  await expect(page.locator('[data-nav-card="true"][data-nav-id="file:readme.md"]')).toHaveAttribute('data-index', '9');
  await expect(page.locator('tr[data-nav-row="true"][data-nav-id="shared"]')).toHaveAttribute('data-index', '2');
  await expect(page.locator('tr[data-nav-row="true"][data-nav-id="file:readme.md"]')).toHaveAttribute('data-index', '11');

  const measured = await page.evaluate(() => window.__seat13State.getMeasured());
  for (const tag of ['rootCard:4', 'subCard:9', 'rootRow:2', 'subRow:11']) {
    assert.ok(measured.includes(tag), `Expected measureRef to fire for ${tag}`);
  }

  // Second click (detail >= 2) + dblclick within 500ms of lastFolderNavAtRef must suppress duplicate subfolder open
  await page.evaluate(() => {
    window.__seat13State.setLastNavNow();
    const card = document.querySelector('[data-nav-card="true"][data-nav-id="file:readme.md"]');
    card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }));
    card.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
  });
  const eventsAfterDebouncedDbl = await page.evaluate(() => window.__seat13State.getEvents());
  assert.ok(
    !eventsAfterDebouncedDbl.includes('openSubCard:file:readme.md'),
    'Second click (detail=2) & dblclick within 500ms of folder navigation must be debounced',
  );

  // 4. Markdown preview rendering + Source editor virtualized gutter + Tab indent + Cmd+S
  const mdPreview = page.locator('[data-inspector-md-preview="true"]');
  await expect(mdPreview).toBeVisible();
  await expect(mdPreview.locator('h1')).toHaveText('Architecture Guide');
  await expect(mdPreview.locator('strong')).toHaveText('bold');
  await expect(mdPreview.locator('blockquote')).toContainText('Quoted invariant line');
  await expect(mdPreview.locator('ul li')).toHaveCount(2);
  await expect(mdPreview.locator('ol li')).toHaveCount(2);
  await expect(mdPreview.locator('pre code')).toContainText('const ok = true;');

  // Switch to Markdown Source mode
  await page.locator('[data-inspector-md-toggle="true"]').click();
  const textarea = page.locator('textarea.library-code-textarea');
  await expect(textarea).toBeVisible();

  // Gutter is virtualized for >120 lines (total ~196 lines -> bounded gutter line count < 120)
  const gutterRenderedLines = await page
    .locator('.library-code-gutter-pre')
    .evaluate((el) => el.textContent.split('\n').length);
  assert.ok(
    gutterRenderedLines > 10 && gutterRenderedLines < 120,
    `Expected virtualized code gutter (<120 lines for ~196-line doc), got ${gutterRenderedLines}`,
  );

  // Tab inserts 2 spaces & Cmd+S fires saveShortcut
  await textarea.focus();
  await textarea.evaluate((el) => {
    el.selectionStart = 0;
    el.selectionEnd = 0;
  });
  await page.keyboard.press('Tab');
  const updatedDraft = await page.evaluate(() => window.__seat13State.getDraft());
  assert.ok(updatedDraft.startsWith('  # Architecture Guide'), 'Tab key must insert 2-space indent');

  await page.keyboard.press('Meta+s');
  const finalEvents = await page.evaluate(() => window.__seat13State.getEvents());
  assert.ok(finalEvents.includes('editCat:cat-starred'), 'Expected editCat event from LibrarySidebarCategoryMenu');
  assert.ok(finalEvents.includes('permHost:host-1'), 'Expected permHost event from LibrarySidebarRowMenu');
  assert.ok(finalEvents.includes('saveShortcut'), 'Expected saveShortcut event on Cmd+S');

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`);
  console.log('PASS [seat-r3-13] Headless Chromium component, markdown, gutter virtualization & menu interactions passed');
} finally {
  await browser?.close().catch(() => {});
  fs.rmSync(temp, { recursive: true, force: true });
}
