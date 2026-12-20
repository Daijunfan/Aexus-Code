// Deterministic before/after performance & scale regression suite.
// Uses isolated temporary state only: zero model calls, zero native child Agents, zero visible windows.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(root, 'package.json'));

function measureHtmlInitialJsKb(htmlPath) {
  if (!fs.existsSync(htmlPath)) return { totalKb: 0, files: [] };
  const dir = path.dirname(htmlPath);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const urls = new Set();
  for (const m of html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+\.m?js)"[^>]*>/g)) {
    urls.add(m[1].replace(/^\.\//, ''));
  }
  let totalBytes = 0;
  const files = [];
  for (const rel of urls) {
    const full = path.join(dir, rel);
    if (fs.existsSync(full)) {
      const sz = fs.statSync(full).size;
      totalBytes += sz;
      files.push({ file: path.basename(rel), kb: +(sz / 1024).toFixed(1) });
    }
  }
  return { totalKb: +(totalBytes / 1024).toFixed(1), files };
}

async function run() {
  const results = {};

  results.bundle = {
    indexHtmlInitialJs: measureHtmlInitialJsKb(path.join(root, 'out/renderer/index.html')),
  };
  const assetsDir = path.join(root, 'out/renderer/assets');
  if (fs.existsSync(assetsDir)) {
    const libChunk = fs.readdirSync(assetsDir).find((n) => /^LibraryView-.*\.js$/.test(n));
    if (libChunk) {
      results.bundle.libraryViewChunkKb = +(fs.statSync(path.join(assetsDir, libChunk)).size / 1024).toFixed(1);
    }
  }

  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-perf-bench-')));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir');
  process.env.AEXUS_BOT_HOME = path.join(tmpRoot, 'home');
  fs.mkdirSync(process.env.AEXUS_BOT_HOME, { recursive: true });

  try {
    const harnessSrc = path.join(tmpRoot, 'harness-entry.ts');
    fs.writeFileSync(
      harnessSrc,
      `
      export { DataService } from ${JSON.stringify(path.join(root, 'src/main/mission-notebook/service.ts'))};
      export { folderDataDirectory } from ${JSON.stringify(path.join(root, 'src/main/mission-notebook/storage.ts'))};
      export { assetPreview, closeAssetPreviews } from ${JSON.stringify(path.join(root, 'src/main/asset-previews.ts'))};
      export { updateStore, patchSession } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))};
      export { withCaller, operatorContext } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))};
      export { assetCatalog, locateAsset } from ${JSON.stringify(path.join(root, 'src/main/assets.ts'))};
      export { workspaceFiles } from ${JSON.stringify(path.join(root, 'src/main/files.ts'))};
      export { queryRows } from ${JSON.stringify(path.join(root, 'src/shared/mission-notebook/database/model.ts'))};
      `,
    );
    const harnessOut = path.join(tmpRoot, 'harness.cjs');
    await build({
      entryPoints: [harnessSrc],
      outfile: harnessOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    });
    const {
      DataService,
      folderDataDirectory,
      assetPreview,
      closeAssetPreviews,
      updateStore,
      patchSession,
      withCaller,
      operatorContext,
      assetCatalog,
      locateAsset,
      workspaceFiles,
      queryRows,
    } = require(harnessOut);

    // 1. Mission Notebook benchmark
    const nbRoot = path.join(tmpRoot, 'notebook');
    fs.mkdirSync(nbRoot, { recursive: true });
    const dataDir = folderDataDirectory(nbRoot);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'collection.json'), JSON.stringify({ format: 'mininotion.collection/v1' }));

    const svc = new DataService(dataDir, nbRoot);
    await svc.request({ jsonrpc: '2.0', id: 'init', method: 'workspace.init', params: { empty: true, name: 'Perf' } });

    const ops = [];
    for (let i = 0; i < 240; i++) {
      ops.push({
        method: 'page.create',
        params: {
          title: `Design Spec ${i}`,
          color: 'white',
          blocks: Array.from({ length: 12 }, (_, b) => ({
            id: `blk-${i}-${b}`,
            type: 'paragraph',
            content: `Performance benchmark paragraph ${b} on page ${i} discussing latency, throughput, indexing, and caching.`,
          })),
        },
      });
    }
    const tSeed0 = performance.now();
    const seedRes = await svc.request({ jsonrpc: '2.0', id: 'seed', method: 'batch', params: { operations: ops }, stateMode: 'none' });
    assert.equal(Boolean(seedRes.error), false, seedRes.error?.message);
    const seedMs = +(performance.now() - tSeed0).toFixed(2);

    const targetPage = svc.workspace.pages[10];

    const tPatch0 = performance.now();
    for (let k = 0; k < 25; k++) {
      const current = svc.workspace.pages.find((p) => p.id === targetPage.id);
      const after = {
        ...current,
        updatedAt: Date.now() + k,
        blocks: current.blocks.map((b, idx) =>
          idx === 0 ? { ...b, content: `Edited keystroke ${k} with low latency!` } : b,
        ),
      };
      const res = await svc.request({
        jsonrpc: '2.0',
        id: `patch-${k}`,
        client: 'gui-bench',
        method: 'workspace.patch',
        stateMode: 'delta',
        params: {
          patch: {
            id: `p-${k}`,
            pages: [{ id: current.id, before: current, after }],
          },
        },
      });
      assert.equal(Boolean(res.error), false, res.error?.message);
    }
    const patch25Ms = +(performance.now() - tPatch0).toFixed(2);

    const tAudit0 = performance.now();
    for (let k = 0; k < 10; k++) {
      const r1 = await svc.request({ jsonrpc: '2.0', id: `info-${k}`, method: 'fs.info', stateMode: 'none' });
      const r2 = await svc.request({ jsonrpc: '2.0', id: `audit-${k}`, method: 'fs.audit', stateMode: 'none' });
      assert.equal(Boolean(r1.error || r2.error), false);
    }
    const infoAudit10Ms = +(performance.now() - tAudit0).toFixed(2);

    const tSearch0 = performance.now();
    for (let k = 0; k < 20; k++) {
      const r = await svc.request({
        jsonrpc: '2.0',
        id: `s-${k}`,
        method: 'search',
        params: { query: k % 2 === 0 ? 'throughput' : 'page 199' },
        stateMode: 'none',
      });
      assert.equal(Boolean(r.error), false);
      const hits = Array.isArray(r.result) ? r.result : r.result?.results ?? [];
      assert.equal(hits.length > 0, true);
    }
    const search20Ms = +(performance.now() - tSearch0).toFixed(2);

    // Database queryRows benchmark (1,500 rows, 4 columns, 20 search queries)
    const dbPage = {
      id: 'db-1',
      parentId: null,
      title: 'Tasks DB',
      blocks: [],
      values: {},
      createdAt: 1,
      updatedAt: 1,
      database: {
        columns: [
          { id: 'c_status', name: 'Status', type: 'status', options: ['Todo', 'Doing', 'Done'] },
          { id: 'c_owner', name: 'Owner', type: 'text' },
          { id: 'c_notes', name: 'Notes', type: 'text' },
          { id: 'c_tags', name: 'Tags', type: 'multiSelect', options: ['Core', 'UI', 'Perf'] },
        ],
        views: [{ id: 'v1', name: 'All', type: 'table', sorts: [{ property: 'c_status', direction: 'asc' }] }],
        activeViewId: 'v1',
      },
    };
    const dbPages = [
      dbPage,
      ...Array.from({ length: 1500 }, (_, i) => ({
        id: `row-${i}`,
        parentId: 'db-1',
        title: `Task Item #${i}`,
        blocks: [],
        values: {
          c_status: ['Todo', 'Doing', 'Done'][i % 3],
          c_owner: `Engineer ${i % 15}`,
          c_notes: `Detailed description for row ${i} covering rendering pipeline optimization`,
          c_tags: i % 2 === 0 ? ['Core', 'Perf'] : ['UI'],
        },
        createdAt: i,
        updatedAt: i,
      })),
    ];
    const tDb0 = performance.now();
    for (let k = 0; k < 20; k++) {
      const matched = queryRows(dbPage, dbPage.database.views[0], dbPages, `row ${1400 + k}`);
      assert.equal(matched.length >= 1, true);
    }
    const dbQuery20Ms = +(performance.now() - tDb0).toFixed(2);

    svc.stopScheduler();
    results.notebook = {
      seed240PagesMs: seedMs,
      typing25PatchesMs: patch25Ms,
      perPatchAvgMs: +(patch25Ms / 25).toFixed(2),
      infoAndAudit10xMs: infoAudit10Ms,
      search20QueriesMs: search20Ms,
      dbSearch1500Rows20xMs: dbQuery20Ms,
    };

    // 2. Store + Assets + Preview worker benchmark
    const wsRootBase = path.join(tmpRoot, 'emp-workspaces');
    fs.mkdirSync(wsRootBase, { recursive: true });
    updateStore((st) => {
      st.sessions = Array.from({ length: 25 }, (_, idx) => {
        const cwd = path.join(wsRootBase, `emp-${idx}`);
        fs.mkdirSync(cwd, { recursive: true });
        return {
          id: `emp-${idx}`,
          engine: 'claude',
          title: `Worker ${idx}`,
          cwd,
          createdAt: Date.now(),
        };
      });
    });

    const emp0Dir = path.join(wsRootBase, 'emp-0');
    const sampleFiles = [];
    for (let i = 0; i < 12; i++) {
      const ext = i % 2 === 0 ? 'py' : 'md';
      const name = `bench_${i}.${ext}`;
      fs.writeFileSync(
        path.join(emp0Dir, name),
        ext === 'py'
          ? `def compute_${i}(items):\n    # 中文注释 ${i}\n    return [x * 2 for x in items]\n`
          : `# 性能报告 ${i}\n\n这是第 ${i} 份基准测试文档，验证缩略图渲染吞吐量。\n`,
      );
      sampleFiles.push(name);
    }

    const tStore0 = performance.now();
    for (let i = 0; i < 30; i++) {
      patchSession(`emp-${i % 25}`, { model: `claude-sonnet-${i}` });
    }
    results.storeWrite30Ms = +(performance.now() - tStore0).toFixed(2);

    const mockCall = async (cmd, args) => {
      if (cmd === 'assets.file' && args.operation === 'info') {
        const empId = args.id.slice('employee:'.length);
        const rootDir = path.join(wsRootBase, empId);
        return workspaceFiles(rootDir, 'copy-info', { path: args.path });
      }
      throw new Error('Unexpected mockCall: ' + cmd);
    };
    const mockResolve = (loc) => ({
      root: path.join(wsRootBase, loc.employee ?? loc.asset.slice('employee:'.length)),
      path: loc.path,
    });

    const tLocate0 = performance.now();
    await withCaller(operatorContext(), async () => {
      for (let i = 0; i < 40; i++) {
        const cat = assetCatalog();
        await locateAsset(`employee:emp-0|${sampleFiles[i % sampleFiles.length]}`, cat, mockCall);
      }
    });
    results.catalogAndLocate40xMs = +(performance.now() - tLocate0).toFixed(2);

    const tThumb0 = performance.now();
    await withCaller(operatorContext(), async () => {
      const out = await Promise.all(
        sampleFiles.map((name) => assetPreview(`employee:emp-0|${name}`, mockCall, mockResolve)),
      );
      assert.equal(
        out.every((p) => p.kind === 'image' && p.data),
        true,
        'Expected all 12 cold previews to render as images',
      );
    });
    results.coldThumbnails12Ms = +(performance.now() - tThumb0).toFixed(2);

    const tWarmThumb0 = performance.now();
    await withCaller(operatorContext(), async () => {
      const out = await Promise.all(
        sampleFiles.map((name) => assetPreview(`employee:emp-0|${name}`, mockCall, mockResolve)),
      );
      assert.equal(out.every((p) => p.kind === 'image'), true);
    });
    results.warmThumbnails12Ms = +(performance.now() - tWarmThumb0).toFixed(2);

    // Measure 12 brand-new uncached files rendered on the already-warm worker pool
    const warmPoolNewFiles = [];
    for (let i = 0; i < 12; i++) {
      const ext = i % 2 === 0 ? 'py' : 'md';
      const name = `warm_pool_${i}.${ext}`;
      fs.writeFileSync(
        path.join(emp0Dir, name),
        ext === 'py'
          ? `def fast_worker_${i}(xs):\n    # 热驻工作线程池渲染 ${i}\n    return sum(xs)\n`
          : `# 热池缩略图 ${i}\n\n零 V8 冷启动开销验证文档 ${i}。\n`,
      );
      warmPoolNewFiles.push(name);
    }
    const tWarmPoolNew0 = performance.now();
    await withCaller(operatorContext(), async () => {
      const out = await Promise.all(
        warmPoolNewFiles.map((name) => assetPreview(`employee:emp-0|${name}`, mockCall, mockResolve)),
      );
      assert.equal(out.every((p) => p.kind === 'image' && p.data), true);
    });
    results.warmPoolNewFiles12Ms = +(performance.now() - tWarmPoolNew0).toFixed(2);

    await closeAssetPreviews();

    // Hard performance & bundle budget assertions
    assert.ok(
      results.bundle.indexHtmlInitialJs.totalKb === 0 || results.bundle.indexHtmlInitialJs.totalKb < 2200,
      `Expected index.html initial JS < 2200 KB, got ${results.bundle.indexHtmlInitialJs.totalKb} KB`,
    );
    if (results.bundle.libraryViewChunkKb !== undefined) {
      assert.ok(
        results.bundle.libraryViewChunkKb < 180,
        `Expected LibraryView chunk < 180 KB, got ${results.bundle.libraryViewChunkKb} KB`,
      );
    }
    assert.ok(
      results.notebook.perPatchAvgMs < 15,
      `Expected Mission Notebook per-patch commit < 15ms, got ${results.notebook.perPatchAvgMs}ms`,
    );
    assert.ok(
      results.warmPoolNewFiles12Ms < 350,
      `Expected warm worker pool 12 new thumbnails < 350ms, got ${results.warmPoolNewFiles12Ms}ms`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('PERF_METRICS=' + JSON.stringify(results, null, 2));
  console.log('PASS performance-benchmark-test');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
