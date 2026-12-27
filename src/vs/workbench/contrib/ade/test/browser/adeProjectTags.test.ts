/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import '../../browser/adeControl.js';
import { IAdeProjectsService } from '../../common/ade.js';
import {
	ADE_PROJECT_TAG_ICONS,
	AdeProjectTagsService,
	createProjectTagFilterBanner,
	IAdeProjectTagsService,
	openProjectTagPickerPopover,
	promptCreateProjectTag,
	renderProjectTagsStrip,
	showProjectTagFilterMenu,
} from '../../browser/adeProjectTags.js';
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

	test('renders drawn SVG icons in project row strip, anchored tag picker popover, custom icon creator, and filter banner', () => {
		const { store, service } = createService();
		const alpha = URI.file('/visual/Alpha');
		const doc = mainWindow.document;
		const host = doc.createElement('div');
		doc.body.appendChild(host);
		store.add({ dispose: () => host.remove() });

		// 1. Row strip renders crisp drawn <svg> icons (no plain-text pills) with Star first.
		service.addTags([alpha], ['urgent', 'star', 'active']);
		store.add(renderProjectTagsStrip(host, alpha, service));
		const rowIcons = Array.from(host.getElementsByClassName('ade-project-tag-icon-btn'));
		assert.strictEqual(rowIcons.length, 3);
		assert.strictEqual(rowIcons[0].getAttribute('data-tag-id'), 'star');
		assert.strictEqual(rowIcons[1].getAttribute('data-tag-id'), 'urgent');
		assert.strictEqual(rowIcons[2].getAttribute('data-tag-id'), 'active');
		for (const btn of rowIcons) {
			assert.strictEqual(btn.getElementsByTagName('svg').length, 1, 'Each row tag should render a drawn SVG icon');
		}
		assert.strictEqual(host.getElementsByClassName('ade-project-tag-pill-label').length, 0, 'Row strip must not render text pills');

		// 2. Anchored visual tag picker popover renders all preset drawn SVGs, toggles in place, and supports creating custom icon tags.
		const popoverHandle = store.add(openProjectTagPickerPopover(host, [alpha], service));
		const popovers = doc.body.getElementsByClassName('ade-tag-picker-popover');
		assert.strictEqual(popovers.length, 1);
		const popover = popovers[0] as HTMLElement;
		const cards = Array.from(popover.getElementsByClassName('ade-tag-picker-card')) as HTMLButtonElement[];
		assert.strictEqual(cards.length, 8);
		for (const card of cards) {
			assert.strictEqual(card.getElementsByTagName('svg').length, 1, 'Every tag picker card must display a drawn SVG icon');
		}
		const coreCard = cards.find(c => c.getAttribute('data-tag-id') === 'core')!;
		assert.ok(coreCard);
		coreCard.click();
		assert.strictEqual(service.hasTag(alpha, 'core'), true);

		// Open inline "+ New" creator, pick custom icon + color, create custom tag.
		const newBtn = popover.getElementsByClassName('ade-tag-picker-new-btn')[0] as HTMLButtonElement;
		newBtn.click();
		const iconChoices = Array.from(popover.getElementsByClassName('ade-tag-icon-choice')) as HTMLButtonElement[];
		assert.strictEqual(iconChoices.length, ADE_PROJECT_TAG_ICONS.length);
		const boltChoice = iconChoices.find(b => b.getAttribute('data-icon-choice') === 'bolt')!;
		boltChoice.click();
		const roseSwatch = Array.from(popover.getElementsByClassName('ade-tag-swatch')).find(b => b.getAttribute('data-color-choice') === 'rose') as HTMLButtonElement;
		roseSwatch.click();
		const nameInput = popover.getElementsByClassName('ade-tag-create-input')[0] as HTMLInputElement;
		nameInput.value = 'Priority';
		const createBtn = popover.getElementsByClassName('ade-tag-create-btn primary')[0] as HTMLButtonElement;
		createBtn.click();

		const created = service.getTag('Priority');
		assert.ok(created, 'Custom tag should be created');
		assert.strictEqual(created.icon, 'bolt');
		assert.strictEqual(created.color, 'rose');
		assert.strictEqual(service.hasTag(alpha, created.id), true);
		popoverHandle.dispose();

		// 3. Filter banner renders the active tag's drawn SVG icon.
		const bannerHandle = store.add(createProjectTagFilterBanner(host, service));
		service.setActiveFilterTag(created.id);
		bannerHandle.update(1, 2, false);
		assert.strictEqual(bannerHandle.banner.hidden, false);
		assert.strictEqual(bannerHandle.banner.getElementsByTagName('svg').length, 1);
		const iconWrap = bannerHandle.banner.getElementsByClassName('ade-tag-svg-icon')[0] as HTMLElement;
		assert.strictEqual(iconWrap.dataset.tagIcon, 'bolt');
	});

	test('mounts popovers inside .monaco-workbench in manual top-layer mode and keeps picker open across multi-select clicks', () => {
		const { store, service } = createService();
		const alpha = URI.file('/popover/Alpha');
		const doc = mainWindow.document;

		const workbench = doc.createElement('div');
		workbench.className = 'monaco-workbench';
		const anchor = doc.createElement('button');
		workbench.appendChild(anchor);
		doc.body.appendChild(workbench);
		store.add({ dispose: () => workbench.remove() });

		// 1. Tag picker mounts inside .monaco-workbench with popover="manual" (inherits --vscode-* vars & top layer).
		const pickerHandle = store.add(openProjectTagPickerPopover(anchor, [alpha], service));
		const picker = workbench.getElementsByClassName('ade-tag-picker-popover')[0] as HTMLElement | undefined;
		assert.ok(picker, 'Tag picker popover should mount inside .monaco-workbench');
		assert.strictEqual(picker.parentElement, workbench);
		assert.strictEqual(picker.getAttribute('popover'), 'manual');

		const findCard = (tagId: string) =>
			Array.from(picker.getElementsByClassName('ade-tag-picker-card')).find(
				c => c.getAttribute('data-tag-id') === tagId
			) as HTMLButtonElement;

		// Multi-select: clicking 3 tags in a row toggles all 3 IN PLACE without detaching cards or closing the popover.
		const starCard = findCard('star');
		const urgentCard = findCard('urgent');
		const coreCard = findCard('core');
		assert.ok(starCard && urgentCard && coreCard);

		for (const [card, tagId] of [[starCard, 'star'], [urgentCard, 'urgent'], [coreCard, 'core']] as const) {
			card.dispatchEvent(new mainWindow.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
			card.click();
			assert.strictEqual(picker.isConnected, true, `Picker must remain open after toggling ${tagId}`);
			assert.strictEqual(card.isConnected, true, `Card for ${tagId} must update in place without detaching`);
			assert.strictEqual(card.classList.contains('is-active'), true);
			assert.strictEqual(card.getAttribute('aria-pressed'), 'true');
			assert.strictEqual(service.hasTag(alpha, tagId), true);
		}
		assert.deepStrictEqual(service.getTagIdsForProject(alpha), ['star', 'urgent', 'core']);

		// Toggling a tag off and clicking Clear Tags both keep the picker open.
		urgentCard.click();
		assert.strictEqual(picker.isConnected, true);
		assert.strictEqual(urgentCard.classList.contains('is-active'), false);
		assert.deepStrictEqual(service.getTagIdsForProject(alpha), ['star', 'core']);

		const footerBtns = Array.from(picker.getElementsByClassName('ade-tag-picker-footer-btn')) as HTMLButtonElement[];
		const clearBtn = footerBtns[0];
		const doneBtn = footerBtns[1];
		clearBtn.click();
		assert.strictEqual(picker.isConnected, true, 'Clear Tags must keep picker open');
		assert.deepStrictEqual(service.getTagIdsForProject(alpha), []);

		// Pressing Escape while inline creator is open closes only the creator, keeping picker open.
		const newBtn = picker.getElementsByClassName('ade-tag-picker-new-btn')[0] as HTMLButtonElement;
		newBtn.click();
		const creatorHost = picker.getElementsByClassName('ade-tag-picker-creator')[0] as HTMLElement;
		assert.strictEqual(creatorHost.hidden, false);
		doc.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		assert.strictEqual(creatorHost.hidden, true);
		assert.strictEqual(picker.isConnected, true);

		// Clicking Done closes the picker cleanly.
		doneBtn.click();
		assert.strictEqual(picker.isConnected, false);
		pickerHandle.dispose();

		// 2. Outside mousedown closes picker; Escape closes standalone create & filter popovers, all mounted in .monaco-workbench.
		const picker2Handle = store.add(openProjectTagPickerPopover(anchor, [alpha], service));
		const picker2 = workbench.getElementsByClassName('ade-tag-picker-popover')[0] as HTMLElement;
		assert.strictEqual(picker2.parentElement, workbench);
		workbench.dispatchEvent(new mainWindow.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
		assert.strictEqual(picker2.isConnected, false, 'Outside mousedown must close picker');
		picker2Handle.dispose();

		promptCreateProjectTag(anchor, service, [alpha]);
		const createPopover = workbench.getElementsByClassName('ade-tag-create-popover')[0] as HTMLElement | undefined;
		assert.ok(createPopover, 'Create tag popover should mount inside .monaco-workbench');
		assert.strictEqual(createPopover.parentElement, workbench);
		assert.strictEqual(createPopover.getAttribute('popover'), 'manual');
		doc.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		assert.strictEqual(createPopover.isConnected, false);

		showProjectTagFilterMenu(anchor, {} as IContextMenuService, service, [alpha]);
		const filterPopover = workbench.getElementsByClassName('ade-tag-filter-popover')[0] as HTMLElement | undefined;
		assert.ok(filterPopover, 'Filter tag popover should mount inside .monaco-workbench');
		assert.strictEqual(filterPopover.parentElement, workbench);
		assert.strictEqual(filterPopover.getAttribute('popover'), 'manual');
		workbench.dispatchEvent(new mainWindow.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
		assert.strictEqual(filterPopover.isConnected, false);
	});
});
