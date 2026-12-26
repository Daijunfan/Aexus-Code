/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Separator, SubmenuAction, toAction } from '../../../../base/common/actions.js';
import { move } from '../../../../base/common/arrays.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { ADE_ACTIVE_SESSIONS_VIEW_ID } from '../common/ade.js';
import { adeBi } from '../common/adeLocalization.js';
import type { AdeActiveSessionsViewPane } from './adeActiveSessionsView.js';

export const SESSION_CATEGORIES_KEY = 'aexus.ade.activeSessions.categories.v1';
export type AdeSessionTier = 'running' | 'idle';
export type AdeSessionFilterTab = 'all' | AdeSessionTier;

export interface ISessionCategory {
	name: string;
	keys: string[];
}

export type SessionFilter = AdeSessionFilterTab | ISessionCategory;

export function filterName(item: SessionFilter): string {
	return typeof item === 'string' ? item : item.name;
}

export function tierDisplayTitle(item: SessionFilter): string {
	if (typeof item !== 'string') { return item.name; }
	switch (item) {
		case 'all': return adeBi('All', '全部');
		case 'running': return adeBi('Running', '运行中');
		case 'idle': return adeBi('Idle', '空闲');
	}
}

// Keep the existing profile format: All is implicit, other items are in display order.
export class AdeSessionCategories {
	private items: (AdeSessionTier | ISessionCategory)[];

	constructor(private readonly storage: IStorageService | undefined, private readonly changed?: (structure: boolean) => void) {
		this.items = storage?.getObject<(AdeSessionTier | ISessionCategory)[]>(SESSION_CATEGORIES_KEY, StorageScope.PROFILE) ?? ['running', 'idle'];
	}

	get order(): SessionFilter[] { return ['all', ...this.items]; }
	get custom(): ISessionCategory[] { return this.items.filter(item => typeof item !== 'string'); }

	private save(structure: boolean): void {
		this.storage?.store(SESSION_CATEGORIES_KEY, this.items, StorageScope.PROFILE, StorageTarget.MACHINE);
		this.changed?.(structure);
	}

	find(name: string): SessionFilter | undefined {
		const key = name.trim().toLowerCase();
		return this.order.find(item => filterName(item).toLowerCase() === key)
			?? this.order.find(item => tierDisplayTitle(item).toLowerCase() === key);
	}

	resolve(name: string): SessionFilter {
		const item = this.find(name);
		if (!item) { throw new Error('Unknown category. Use category list.'); }
		return item;
	}

	category(name: string): ISessionCategory {
		const item = this.resolve(name);
		if (typeof item === 'string') { throw new Error('Built-in categories have automatic membership and fixed names.'); }
		return item;
	}

	validate(name: string, current?: ISessionCategory): string | undefined {
		if (!name.trim()) { return adeBi('Enter a category name.', '请输入分类名称。'); }
		const match = this.find(name);
		if (match && match !== current) { return adeBi('This name is already in use.', '该名称已被使用。'); }
		return undefined;
	}

	edit(name: string, current?: ISessionCategory, keys: string[] = []): ISessionCategory {
		const error = this.validate(name, current);
		if (error) { throw new Error(error); }
		const item = current ?? { name: '', keys: [...new Set(keys)] };
		item.name = name.trim();
		if (!current) { this.items.push(item); }
		this.save(true);
		return item;
	}

	delete(item: ISessionCategory): void {
		this.items = this.items.filter(filter => filter !== item);
		this.save(true);
	}

	update(item: ISessionCategory, action: 'add' | 'remove' | 'set', keys: readonly string[]): void {
		const members = new Set(action === 'set' ? [] : item.keys);
		for (const key of keys) {
			if (action === 'remove') { members.delete(key); }
			else { members.add(key); }
		}
		item.keys = [...members];
		this.save(false);
	}

	forget(key: string): void {
		let changed = false;
		for (const item of this.custom) {
			if (item.keys.includes(key)) {
				item.keys = item.keys.filter(k => k !== key);
				changed = true;
			}
		}
		if (changed) { this.save(false); }
	}

	// A pointer drag has already moved its DOM node. Keep it mounted through settling.
	move(item: SessionFilter, to: number, rendered = false): void {
		const from = this.order.indexOf(item);
		if (from < 1 || to < 1 || to > this.items.length) { throw new Error('All must stay first.'); }
		move(this.items, from - 1, to - 1);
		this.save(!rendered);
	}

	reorder(names: string[]): void {
		const next = names.map(name => this.resolve(name));
		if (next[0] !== 'all' || next.length !== this.order.length || new Set(next).size !== next.length) {
			throw new Error('Supply every category exactly once, starting with All.');
		}
		this.items = next.filter(item => item !== 'all');
		this.save(true);
	}
}

// All three session lists edit the same category model without changing the visible pane.
export function sessionCategoryMenu(factory: IInstantiationService, key: string): SubmenuAction {
	const { categories, quick } = factory.invokeFunction(accessor => ({
		categories: accessor.get(IViewsService).getViewWithId<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID)?.categories
			?? new AdeSessionCategories(accessor.get(IStorageService)),
		quick: accessor.get(IQuickInputService),
	}));
	const choices = categories.custom.map((item, i) => toAction({
		id: 'ade.category.toggle.' + i, label: item.name, checked: item.keys.includes(key),
		run: () => categories.update(item, item.keys.includes(key) ? 'remove' : 'add', [key]),
	}));
	const create = toAction({
		id: 'ade.category.new', label: adeBi('New Category…', '新建分类…'),
		run: async () => {
			const name = await quick.input({ prompt: adeBi('New category for this session', '为此会话新建分类'), validateInput: async value => categories.validate(value) });
			if (name) { categories.edit(name, undefined, [key]); }
		},
	});
	return new SubmenuAction('ade.categories', adeBi('Add to Category', '添加到分类'), Separator.join(choices, [create]));
}
