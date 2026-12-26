/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import '../../browser/adeControl.js';
import { IAdeProjectsService } from '../../common/ade.js';
import { AdeProjectTagsService, IAdeProjectTagsService } from '../../browser/adeProjectTags.js';
import { IAdeSessionsService } from '../../browser/adeSessionsService.js';
import { Event } from '../../../../../base/common/event.js';

suite('AdeProjectTags', () => {
	const suiteStore = ensureNoDisposablesAreLeakedInTestSuite();

	function createService() {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const contextKeys = inst.get(IContextKeyService);
		const service = store.add(new AdeProjectTagsService(storage, contextKeys));
		return { store, inst, storage, contextKeys, service };
	}

	test('exposes 8 built-in presets, supports multi-tag CRUD, custom tags, alias migration, and filter state', () => {
		const { service, contextKeys } = createService();
		const alpha = URI.file('/projects/Alpha/');
		const alphaNoSlash = URI.file('/projects/Alpha');
		const cloud = URI.parse('aexus-ssh://old-alias/home/dev/app');
		const cloudMigrated = URI.parse('aexus-ssh://new-alias/home/dev/app');

		const builtins = service.getAllTags();
		assert.strictEqual(builtins.length, 8);
		assert.deepStrictEqual(builtins.map(t => t.id), ['star', 'urgent', 'active', 'core', 'research', 'work', 'personal', 'archive']);

		// Canonical trailing-slash normalization + multi-tag add/remove/toggle/clear.
		service.addTags([alpha], ['urgent', 'star', 'core']);
		assert.deepStrictEqual(service.getTagIdsForProject(alphaNoSlash), ['star', 'urgent', 'core']);
		assert.strictEqual(service.isStarred(alphaNoSlash), true);
		assert.strictEqual(service.toggleTag([alphaNoSlash], 'star'), false);
		assert.strictEqual(service.isStarred(alphaNoSlash), false);
		service.removeTags([alpha], ['urgent']);
		assert.deepStrictEqual(service.getTagIdsForProject(alphaNoSlash), ['core']);

		// Custom tag creation, duplicate rejection, assignment, and deletion pruning.
		const custom = service.createCustomTag('Client Demo', 'violet');
		assert.strictEqual(custom.id, 'custom:client-demo');
		assert.strictEqual(custom.builtin, false);
		assert.throws(() => service.createCustomTag('client demo', 'rose'));
		assert.throws(() => service.deleteCustomTag('star'));

		service.addTags([alpha, cloud], [custom.id, 'star']);
		assert.strictEqual(service.hasTag(alpha, custom.id), true);
		assert.strictEqual(service.hasTag(cloud, custom.id), true);

		// Filter state updates context key and clears when active custom tag is deleted.
		service.setActiveFilterTag(custom.id);
		assert.strictEqual(service.activeFilterTagId, custom.id);
		assert.strictEqual(contextKeys.getContextKeyValue('adeProjectTagFilterActive'), true);

		assert.strictEqual(service.deleteCustomTag(custom.id), true);
		assert.strictEqual(service.activeFilterTagId, undefined);
		assert.strictEqual(contextKeys.getContextKeyValue('adeProjectTagFilterActive'), false);
		assert.strictEqual(service.hasTag(alpha, custom.id), false);

		// Cloud host alias migration rewrites aexus-ssh authority and preserves tags.
		const migratedCount = service.migrateCloudHostAlias('old-alias', 'new-alias');
		assert.strictEqual(migratedCount, 1);
		assert.deepStrictEqual(service.getTagIdsForProject(cloudMigrated), ['star']);
		assert.deepStrictEqual(service.getTagIdsForProject(cloud), []);

		service.clearTags([alpha]);
		assert.deepStrictEqual(service.getTagIdsForProject(alpha), []);
	});

	test('Secretary CLI supports project tag list/add/remove/clear/create/delete/filter and includes tags in project list', async () => {
		const { inst, service } = createService();
		inst.stub(IAdeProjectTagsService, service);
		inst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, onDidChangeSessions: Event.None, catalog: async () => [] });

		const alphaUri = URI.file('/cli/Alpha');
		const betaUri = URI.file('/cli/Beta');
		const projects = inst.get(IAdeProjectsService);
		projects.registerProject(alphaUri, 'Alpha');
		projects.registerProject(betaUri, 'Beta');
		const alphaFolder = { name: 'Alpha', uri: alphaUri, index: 0, toResource: (rel: string) => URI.joinPath(alphaUri, rel) };
		const betaFolder = { name: 'Beta', uri: betaUri, index: 1, toResource: (rel: string) => URI.joinPath(betaUri, rel) };
		inst.stub(IProjectNavigationService, {
			orderedProjects: [alphaFolder, betaFolder],
			selectedProject: alphaFolder,
			focusedProject: undefined,
			isPinned: () => false,
			showsSessions: () => false,
		});

		const control = <T = unknown>(...args: string[]) =>
			inst.invokeFunction(CommandsRegistry.getCommand('aexus.ade.control')!.handler, args) as unknown as Promise<T>;

		const created = await control<{ id: string; label: string; color: string }>('project', 'tag', 'create', 'Launch', '--color', 'emerald');
		assert.strictEqual(created.id, 'custom:launch');
		assert.strictEqual(created.color, 'emerald');

		const added = await control<{ uri: string; tags: string[] }>('project', 'tag', 'add', 'Alpha', 'star', 'Launch');
		assert.deepStrictEqual(added.tags, ['star', 'custom:launch']);

		const list = await control<Array<{ name: string; tags: string[] }>>('project', 'list');
		assert.deepStrictEqual(list.find(p => p.name === 'Alpha')?.tags, ['star', 'custom:launch']);
		assert.deepStrictEqual(list.find(p => p.name === 'Beta')?.tags, []);

		const filtered = await control<{ activeFilter: string | null; projects: Array<{ name: string }> }>('project', 'tag', 'filter', 'Launch');
		assert.strictEqual(filtered.activeFilter, 'custom:launch');
		assert.deepStrictEqual(filtered.projects.map(p => p.name), ['Alpha']);

		const clearedFilter = await control<{ activeFilter: string | null; projects: Array<{ name: string }> }>('project', 'tag', 'filter', '--clear');
		assert.strictEqual(clearedFilter.activeFilter, null);
		assert.strictEqual(clearedFilter.projects.length, list.length);
		assert.ok(clearedFilter.projects.some(p => p.name === 'Alpha') && clearedFilter.projects.some(p => p.name === 'Beta'));

		const removed = await control<{ tags: string[] }>('project', 'tag', 'remove', 'Alpha', 'star');
		assert.deepStrictEqual(removed.tags, ['custom:launch']);

		const tagList = await control<Array<{ id: string; count: number }>>('project', 'tag', 'list');
		assert.strictEqual(tagList.find(t => t.id === 'custom:launch')?.count, 1);

		await control('project', 'tag', 'clear', 'Alpha');
		assert.deepStrictEqual(service.getTagIdsForProject(alphaUri), []);

		const deleted = await control<{ deleted: boolean }>('project', 'tag', 'delete', 'Launch');
		assert.strictEqual(deleted.deleted, true);
	});
});
