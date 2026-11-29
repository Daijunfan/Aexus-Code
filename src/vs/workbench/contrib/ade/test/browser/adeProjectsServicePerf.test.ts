/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { TestAdeControlCenterService, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestContextService } from '../../../../test/common/workbenchTestServices.js';
import { AdeProjectsService } from '../../browser/adeProjectsService.js';
import { IAdeProjectsService } from '../../common/ade.js';

suite('P0-A AdeProjectsService Snapshot Coalescing, Lazy Collapse Hydration & Host Cache', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('coalesces concurrent snapshot fetches via _inflightSnapshots and lazy-hydrates collapsed folders', async () => {
		const controlCenter = store.add(new TestAdeControlCenterService());
		const folderExpanded = URI.file('/ade/expanded-repo');
		const folderCollapsed = URI.file('/ade/collapsed-repo');
		await controlCenter.registerWorkspaceFolder({ folderUri: folderExpanded.toString(), displayName: 'Expanded', host: 'local' });
		await controlCenter.registerWorkspaceFolder({ folderUri: folderCollapsed.toString(), displayName: 'Collapsed', host: 'local' });
		const pageExpanded = await controlCenter.createProject({ folderUri: folderExpanded.toString(), name: 'Exp Page' });
		const pageCollapsed = await controlCenter.createProject({ folderUri: folderCollapsed.toString(), name: 'Col Page' });
		await controlCenter.setWorkspaceFolderCollapsed(folderCollapsed.toString(), true);

		const snapshotCalls = new Map<string, number>();
		const origGetSnapshot = controlCenter.getProjectSnapshot.bind(controlCenter);
		controlCenter.getProjectSnapshot = async (projectId: string) => {
			snapshotCalls.set(projectId, (snapshotCalls.get(projectId) ?? 0) + 1);
			await new Promise<void>(r => setTimeout(r, 15));
			return origGetSnapshot(projectId);
		};

		const instantiation = workbenchInstantiationService({
			contextService: () => new TestContextService(new Workspace('ade-perf', [])),
			adeControlCenterService: () => controlCenter,
		}, store);
		const projects = instantiation.get(IAdeProjectsService) as AdeProjectsService;
		await projects.whenReady();

		// Collapsed folder's page must NOT be eagerly fetched during cold refreshCatalog()
		assert.strictEqual(snapshotCalls.get(pageExpanded.meta.project_id), 1, 'Expanded project must be hydrated on startup');
		assert.strictEqual(snapshotCalls.get(pageCollapsed.meta.project_id) ?? 0, 0, 'Collapsed project must be skipped on startup refreshCatalog()');
		assert.strictEqual(projects.getCachedProjectSnapshot(pageCollapsed.meta.project_id), undefined);

		// Concurrent snapshot requests for the same project coalesce into a single IPC call
		snapshotCalls.clear();
		const [s1, s2, s3] = await Promise.all([
			projects.fetchProjectSnapshotCoalesced(pageExpanded.meta.project_id),
			projects.fetchProjectSnapshotCoalesced(pageExpanded.meta.project_id),
			projects.fetchProjectSnapshotCoalesced(pageExpanded.meta.project_id),
		]);
		assert.strictEqual(snapshotCalls.get(pageExpanded.meta.project_id), 1, 'Concurrent snapshot fetches must share one inflight promise');
		assert.ok(s1 && s2 && s3);

		// Expanding the collapsed folder lazily hydrates its unhydrated pages
		await projects.setFolderCollapsed(folderCollapsed, false);
		assert.strictEqual(snapshotCalls.get(pageCollapsed.meta.project_id), 1, 'Expanding a collapsed folder must lazily hydrate its project pages');
		assert.ok(projects.getCachedProjectSnapshot(pageCollapsed.meta.project_id));
	});

	test('deduplicates listHostsCached() with 5s TTL and invalidates on onDidChangeHosts', async () => {
		const onDidChangeHosts = store.add(new Emitter<void>());
		let listCalls = 0;
		const hosts: IAdeCloudHost[] = [{
			id: 'h1',
			name: 'Box1',
			alias: 'box1',
			hostName: '10.0.0.1',
			port: 22,
			os: 'linux',
			recentDirectories: [],
			source: 'user',
			createdAt: 1,
			updatedAt: 1,
		}];
		const mockCloudHosts: Partial<IAdeCloudHostBackendService> = {
			onDidChangeHosts: onDidChangeHosts.event,
			listHosts: async () => {
				listCalls++;
				await new Promise<void>(r => setTimeout(r, 10));
				return hosts;
			},
		};

		const controlCenter = store.add(new TestAdeControlCenterService());
		const instantiation = workbenchInstantiationService({
			contextService: () => new TestContextService(new Workspace('ade-hosts', [])),
			adeControlCenterService: () => controlCenter,
		}, store);
		instantiation.stub(IAdeCloudHostBackendService, mockCloudHosts as IAdeCloudHostBackendService);

		const projects = store.add(instantiation.createInstance(AdeProjectsService));
		await projects.whenReady();

		const [h1, h2, h3] = await Promise.all([
			projects.listHostsCached(),
			projects.listHostsCached(),
			projects.listHostsCached(),
		]);
		assert.strictEqual(listCalls, 1, 'Concurrent listHostsCached() calls must share one inflight promise');
		assert.strictEqual(h1.length, 1);
		assert.strictEqual(h2.length, 1);
		assert.strictEqual(h3.length, 1);

		// Within 5s TTL -> 0 new calls
		await projects.listHostsCached();
		assert.strictEqual(listCalls, 1, 'Subsequent listHostsCached() within 5s TTL must hit cache');

		// Host change invalidates cache
		onDidChangeHosts.fire();
		await projects.listHostsCached();
		assert.strictEqual(listCalls, 2, 'onDidChangeHosts must invalidate 5s host cache');
	});
});
