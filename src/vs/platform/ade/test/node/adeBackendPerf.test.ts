/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import { Emitter } from '../../../../base/common/event.js';
import * as path from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../common/adeCloudHosts.js';
import { AdeControlCenterService } from '../../node/adeControlCenterService.js';
import { AdeEngineProbeService } from '../../node/adeEngineProbeService.js';
import { AdeSingleSqliteDatabase } from '../../node/adeSqliteStore.js';

suite('P0-A Backend & Read-Path Performance Surgery', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let tempDir: string;

	setup(async () => {
		const baseTmp = isWindows ? os.tmpdir() : '/tmp';
		tempDir = await fs.promises.mkdtemp(path.join(baseTmp, 'ade-backend-perf-'));
	});

	teardown(async () => {
		if (tempDir) {
			await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
		}
	});

	test('1. AdeSingleSqliteDatabase configures performance PRAGMAs and bounded Prepared Statement LRU cache cleared on close', async () => {
		const dbPath = path.join(tempDir, 'perf.db');
		const db = new AdeSingleSqliteDatabase(
			dbPath,
			`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`,
			{ maxPreparedStatements: 3 },
		);

		try {
			const tempStore = await db.get<{ temp_store?: number }>('PRAGMA temp_store;');
			const cacheSize = await db.get<{ cache_size?: number }>('PRAGMA cache_size;');
			const foreignKeys = await db.get<{ foreign_keys?: number }>('PRAGMA foreign_keys;');
			assert.strictEqual(tempStore?.temp_store, 2, 'PRAGMA temp_store must be MEMORY (2)');
			assert.strictEqual(cacheSize?.cache_size, -16000, 'PRAGMA cache_size must be -16000');
			assert.strictEqual(foreignKeys?.foreign_keys, 1, 'PRAGMA foreign_keys must remain ON (1)');

			const revBefore = db.mutationRevision;
			await db.run(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, ['a', '1']);
			await db.run(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, ['b', '2']);
			assert.ok(db.mutationRevision > revBefore, 'mutationRevision must increment on writes');

			// Repeated query reuses compiled statement (cache hit), including 0-parameter queries
			const r1 = await db.get<{ v: string }>(`SELECT v FROM kv WHERE k = ?`, ['a']);
			const r2 = await db.get<{ v: string }>(`SELECT v FROM kv WHERE k = ?`, ['b']);
			assert.strictEqual(r1?.v, '1');
			assert.strictEqual(r2?.v, '2');
			const zeroParam1 = await db.get<{ k: string }>(`SELECT k FROM kv WHERE k = 'a'`);
			const zeroParam2 = await db.get<{ k: string }>(`SELECT k FROM kv WHERE k = 'a'`);
			assert.strictEqual(zeroParam1?.k, 'a');
			assert.strictEqual(zeroParam2?.k, 'a', '0-parameter prepared statement reuse must reset cursor and return row on every call');
			assert.ok(db.preparedStatementCacheStats.hits >= 3, 'Repeated INSERT and SELECT queries must hit prepared statement LRU cache');

			// Exceed capacity (3) to verify bounded LRU eviction
			await db.all(`SELECT k FROM kv ORDER BY k ASC`);
			await db.all(`SELECT v FROM kv ORDER BY v DESC`);
			await db.get(`SELECT COUNT(*) AS cnt FROM kv`);
			assert.strictEqual(db.preparedStatementCacheSize, 3, 'Prepared statement cache must stay bounded to maxPreparedStatements');
			assert.ok(db.preparedStatementCacheStats.evictions >= 1, 'Oldest prepared statements must be evicted when capacity is exceeded');
		} finally {
			await db.checkpointAndClose();
		}
		assert.strictEqual(db.preparedStatementCacheSize, 0, 'Prepared statement cache must be cleared on DB close');
	});

	test('2. AdeControlCenterService gates syncProjectHostsTableInTx behind host-catalog version and caches unchanged snapshots', async () => {
		const onDidChangeHosts = store.add(new Emitter<void>());
		let listHostsCalls = 0;
		let hostsList: IAdeCloudHost[] = [{
			id: 'h1',
			name: 'GPU-Alpha',
			alias: 'gpu-alpha',
			hostName: '10.10.0.1',
			port: 22,
			os: 'linux',
			recentDirectories: [],
			source: 'user',
			createdAt: 1,
			updatedAt: 1,
		}];

		const mockCloud: Partial<IAdeCloudHostBackendService> = {
			onDidChangeHosts: onDidChangeHosts.event,
			listHosts: async () => {
				listHostsCalls++;
				return hostsList;
			},
			getHost: async (needle: string) => hostsList.find(h => h.id === needle || h.alias === needle || h.hostName === needle),
		};

		const wsDir = path.join(tempDir, 'ws-cc');
		await fs.promises.mkdir(wsDir, { recursive: true });
		const svc = new AdeControlCenterService({
			adeHomeDir: path.join(tempDir, 'cc-home'),
			socketPath: path.join(tempDir, 'cc.sock'),
			persistIdempotencyLedger: false,
			cloudHostService: mockCloud as IAdeCloudHostBackendService,
			customLocalEngineProber: async () => ['claude'],
		});

		try {
			await svc.whenReady();
			const created = await svc.createProject({ folderUri: URI.file(wsDir).toString(), name: 'PerfProject' });
			const projectId = created.meta.project_id;
			assert.strictEqual(created.hosts.length, 1);

			const callsAfterCreate = listHostsCalls;
			// Repeated read polls MUST NOT re-sync project_hosts or call listHosts()
			const poll1 = await svc.getProjectSnapshot(projectId);
			const poll2 = await svc.getProjectSnapshot(projectId);
			const poll3 = await svc.getProjectSnapshot(projectId);
			assert.ok(poll1 && poll2 && poll3);
			assert.strictEqual(listHostsCalls, callsAfterCreate, 'Repeated read snapshots must not call listHosts() when host catalog version is unchanged');
			assert.strictEqual(poll1, poll2, 'Unchanged read poll must return cached snapshot');
			assert.strictEqual(poll2, poll3, 'Unchanged read poll must return cached snapshot');

			// Mutating project invalidates snapshot cache without triggering host sync
			await svc.uiCreateAgent({
				projectId,
				parentId: null,
				level: 1,
				name: 'Lead',
				roleSummary: 'Lead',
				host: 'local',
				engine: 'claude',
				model: 'claude-sonnet-4-6',
				effort: 'medium',
			});
			const afterAgent = await svc.getProjectSnapshot(projectId);
			assert.strictEqual(afterAgent?.agents.length, 1);
			assert.strictEqual(listHostsCalls, callsAfterCreate, 'Agent mutation must not trigger redundant listHosts() sync');

			// Firing onDidChangeHosts bumps hostCatalogVersion and triggers host re-sync on next snapshot
			hostsList = [
				...hostsList,
				{
					id: 'h2',
					name: 'GPU-Beta',
					alias: 'gpu-beta',
					hostName: '10.10.0.2',
					port: 22,
					os: 'linux',
					recentDirectories: [],
					source: 'user',
					createdAt: 2,
					updatedAt: 2,
				},
			];
			onDidChangeHosts.fire();

			const afterHostChange = await svc.getProjectSnapshot(projectId);
			assert.strictEqual(listHostsCalls, callsAfterCreate + 1, 'Host change event must trigger exactly one host re-sync on next snapshot');
			assert.strictEqual(afterHostChange?.hosts.length, 2);

			// Subsequent read poll is cached again with 0 listHosts calls
			await svc.getProjectSnapshot(projectId);
			assert.strictEqual(listHostsCalls, callsAfterCreate + 1);
		} finally {
			await svc.gracefulShutdown();
		}
	});

	test('3. AdeEngineProbeService deduplicates concurrent probeEngines() and serves 0ms SWR cold-start cache with background revalidation', async () => {
		const swrCachePath = path.join(tempDir, 'swr', 'engine-probe-swr.json');
		const fakeHome = path.join(tempDir, 'fake-home');
		await fs.promises.mkdir(path.join(fakeHome, '.claude'), { recursive: true });
		await fs.promises.writeFile(
			path.join(fakeHome, '.claude', 'settings.json'),
			JSON.stringify({ model: 'custom-fast-model' }),
			'utf8',
		);

		let probeCount = 0;
		const prober1 = new AdeEngineProbeService({
			homedir: fakeHome,
			swrCachePath,
			customLocalProber: async () => {
				probeCount++;
				await new Promise<void>(r => setTimeout(r, 30));
				return ['claude', 'codex'];
			},
		});

		// Concurrent probeEngines() calls share one inflight promise
		const [e1, e2, e3] = await Promise.all([
			prober1.probeEngines('local'),
			prober1.probeEngines('local'),
			prober1.probeEngines('local'),
		]);
		assert.strictEqual(probeCount, 1, 'Concurrent probeEngines() calls must share one inflight probe');
		assert.deepStrictEqual(e1, ['claude', 'codex']);
		assert.deepStrictEqual(e2, e1);
		assert.deepStrictEqual(e3, e1);

		const m1 = await prober1.probeModels('local', 'claude');
		assert.strictEqual(m1.models[0], 'custom-fast-model');
		await prober1.flushSwrCache();

		// Cold-start instance 2 reads SWR cache immediately while revalidating in background
		let bgResolve!: () => void;
		const bgDone = new Promise<void>(r => { bgResolve = r; });
		let bgProbeCount = 0;
		const prober2 = new AdeEngineProbeService({
			homedir: fakeHome,
			swrCachePath,
			customLocalProber: async () => {
				bgProbeCount++;
				await new Promise<void>(r => setTimeout(r, 40));
				bgResolve();
				return ['claude', 'codex', 'dsh'];
			},
		});

		const t0 = Date.now();
		const coldEngines = await prober2.probeEngines('local');
		const elapsedMs = Date.now() - t0;
		assert.deepStrictEqual(coldEngines, ['claude', 'codex'], 'Cold start must return persisted SWR engines immediately');
		assert.ok(elapsedMs < 35, `Expected near-0ms SWR hit, got ${elapsedMs}ms`);

		const coldModels = await prober2.probeModels('local', 'claude');
		assert.strictEqual(coldModels.models[0], 'custom-fast-model', 'Cold start must return persisted SWR models immediately');

		// Wait for background revalidation to finish and update memory cache
		await bgDone;
		await new Promise<void>(r => setTimeout(r, 15));
		assert.strictEqual(bgProbeCount, 1, 'Background revalidation must run once');
		const refreshedEngines = await prober2.probeEngines('local');
		assert.deepStrictEqual(refreshedEngines, ['claude', 'codex', 'dsh'], 'Background revalidation must refresh cached engines');
	});
});
