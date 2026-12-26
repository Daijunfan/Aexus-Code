/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/adeProjectTags.css';
import { $, addDisposableListener, append, clearNode, EventHelper, EventType, getWindow } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { IAction, Separator, SubmenuAction, toAction } from '../../../../base/common/actions.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { MenuId } from '../../../../platform/actions/common/actions.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { adeBi } from '../common/adeLocalization.js';

export const PROJECT_TAGS_STORAGE_KEY = 'aexus.projectTags.v1';

export const AdeProjectTagFilterActiveContext = new RawContextKey<boolean>('adeProjectTagFilterActive', false);
export const ExplorerProjectStarredContext = new RawContextKey<boolean>('explorerProjectStarred', false);
export const ExplorerProjectTagsSubmenuId = MenuId.for('ExplorerProjectTagsSubmenu');

export type AdeProjectTagColor = 'amber' | 'rose' | 'emerald' | 'sky' | 'violet' | 'indigo' | 'teal' | 'slate';

export const ADE_PROJECT_TAG_COLORS: readonly AdeProjectTagColor[] = [
	'amber',
	'rose',
	'emerald',
	'sky',
	'violet',
	'indigo',
	'teal',
	'slate',
];

export interface IAdeProjectTag {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly color: AdeProjectTagColor;
	readonly builtin: boolean;
}

interface IStoredCustomTag {
	readonly id: string;
	readonly label: string;
	readonly icon?: string;
	readonly color: AdeProjectTagColor;
}

interface IStoredProjectTagsState {
	readonly version: 1;
	readonly customTags: IStoredCustomTag[];
	readonly assignments: Record<string, string[]>;
}

interface IBuiltinPresetDef {
	readonly id: string;
	readonly en: string;
	readonly zh: string;
	readonly icon: string;
	readonly color: AdeProjectTagColor;
}

const BUILTIN_PRESETS: readonly IBuiltinPresetDef[] = [
	{ id: 'star', en: 'Starred', zh: '星标', icon: 'star-full', color: 'amber' },
	{ id: 'urgent', en: 'Urgent', zh: '紧急', icon: 'flame', color: 'rose' },
	{ id: 'active', en: 'Active', zh: '进行中', icon: 'rocket', color: 'emerald' },
	{ id: 'core', en: 'Core', zh: '核心', icon: 'ruby', color: 'sky' },
	{ id: 'research', en: 'Experiment', zh: '实验', icon: 'beaker', color: 'violet' },
	{ id: 'work', en: 'Work', zh: '工作', icon: 'briefcase', color: 'indigo' },
	{ id: 'personal', en: 'Personal', zh: '个人', icon: 'home', color: 'teal' },
	{ id: 'archive', en: 'Archive', zh: '归档', icon: 'archive', color: 'slate' },
];

const BUILTIN_ID_SET = new Set(BUILTIN_PRESETS.map(p => p.id));

export function isValidProjectTagColor(color: string): color is AdeProjectTagColor {
	return (ADE_PROJECT_TAG_COLORS as readonly string[]).includes(color);
}

export function canonicalProjectTagUriKey(uri: URI): string {
	const normalized = uri.authority
		? uri.with({ authority: uri.authority.toLowerCase() })
		: uri;
	return removeTrailingPathSeparator(normalized).toString();
}

export function migrateProjectTagsCloudHostAliasInStorage(storageService: IStorageService, fromAlias: string, toAlias: string): number {
	const fromLower = fromAlias.trim().toLowerCase();
	const toLower = toAlias.trim().toLowerCase();
	if (!fromLower || !toLower || fromLower === toLower) { return 0; }
	const raw = storageService.getObject<Partial<IStoredProjectTagsState>>(PROJECT_TAGS_STORAGE_KEY, StorageScope.PROFILE);
	if (!raw?.assignments || typeof raw.assignments !== 'object') { return 0; }
	let migrated = 0;
	const nextAssignments: Record<string, string[]> = {};
	for (const [key, list] of Object.entries(raw.assignments)) {
		if (!key || !Array.isArray(list)) { continue; }
		let targetKey = key;
		try {
			const parsed = URI.parse(key);
			if (parsed.scheme === AEXUS_SSH_SCHEME && parsed.authority.toLowerCase() === fromLower) {
				targetKey = canonicalProjectTagUriKey(parsed.with({ authority: toLower }));
				migrated++;
			}
		} catch {
			// Keep unparseable keys untouched
		}
		const merged = [...(nextAssignments[targetKey] ?? [])];
		for (const tagId of list) {
			if (typeof tagId === 'string' && !merged.includes(tagId)) { merged.push(tagId); }
		}
		if (merged.length > 0) {
			nextAssignments[targetKey] = merged;
		}
	}
	if (migrated > 0) {
		const payload: IStoredProjectTagsState = {
			version: 1,
			customTags: Array.isArray(raw.customTags) ? raw.customTags : [],
			assignments: nextAssignments,
		};
		storageService.store(PROJECT_TAGS_STORAGE_KEY, payload, StorageScope.PROFILE, StorageTarget.USER);
	}
	return migrated;
}

function slugifyTagName(name: string): string {
	const base = name.trim().toLowerCase()
		.replace(/[\s_]+/g, '-')
		.replace(/[^a-z0-9\u4e00-\u9fff-]+/g, '')
		.replace(/^-+|-+$/g, '');
	return base || 'tag';
}

export const IAdeProjectTagsService = createDecorator<IAdeProjectTagsService>('adeProjectTagsService');

export interface IAdeProjectTagsService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeTags: Event<void>;
	readonly onDidChangeFilter: Event<string | undefined>;
	readonly activeFilterTagId: string | undefined;

	getAllTags(): readonly IAdeProjectTag[];
	getTag(idOrName: string): IAdeProjectTag | undefined;
	getTagsForProject(uri: URI): readonly IAdeProjectTag[];
	getTagIdsForProject(uri: URI): readonly string[];
	hasTag(uri: URI, tagId: string): boolean;
	isStarred(uri: URI): boolean;

	addTags(uris: readonly URI[], tagIds: readonly string[]): void;
	removeTags(uris: readonly URI[], tagIds: readonly string[]): void;
	toggleTag(uris: readonly URI[], tagId: string): boolean;
	clearTags(uris: readonly URI[]): void;

	createCustomTag(name: string, color?: AdeProjectTagColor, icon?: string): IAdeProjectTag;
	deleteCustomTag(idOrName: string): boolean;
	setActiveFilterTag(tagId: string | undefined): void;
	migrateCloudHostAlias(fromAlias: string, toAlias: string): number;
}

export class AdeProjectTagsService extends Disposable implements IAdeProjectTagsService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeTags = this._register(new Emitter<void>());
	readonly onDidChangeTags: Event<void> = this._onDidChangeTags.event;

	private readonly _onDidChangeFilter = this._register(new Emitter<string | undefined>());
	readonly onDidChangeFilter: Event<string | undefined> = this._onDidChangeFilter.event;

	private customTags: IStoredCustomTag[] = [];
	private assignments = new Map<string, string[]>();
	private _activeFilterTagId: string | undefined;
	private readonly filterActiveContext: IContextKey<boolean>;

	constructor(
		@IStorageService private readonly storageService: IStorageService,
		@IContextKeyService contextKeyService: IContextKeyService,
	) {
		super();
		this.filterActiveContext = AdeProjectTagFilterActiveContext.bindTo(contextKeyService);
		this.loadFromStorage();
		this._register(this.storageService.onDidChangeValue(StorageScope.PROFILE, PROJECT_TAGS_STORAGE_KEY, this._store)(() => {
			this.loadFromStorage();
			if (this._activeFilterTagId && !this.getTag(this._activeFilterTagId)) {
				this.setActiveFilterTag(undefined);
			}
			this._onDidChangeTags.fire();
		}));
	}

	get activeFilterTagId(): string | undefined {
		return this._activeFilterTagId;
	}

	private loadFromStorage(): void {
		const raw = this.storageService.getObject<Partial<IStoredProjectTagsState>>(PROJECT_TAGS_STORAGE_KEY, StorageScope.PROFILE);
		const loadedCustom: IStoredCustomTag[] = [];
		const seenCustom = new Set<string>();
		if (Array.isArray(raw?.customTags)) {
			for (const entry of raw.customTags) {
				if (!entry || typeof entry.id !== 'string' || typeof entry.label !== 'string') { continue; }
				const id = entry.id.trim();
				const label = entry.label.trim();
				if (!id || !label || BUILTIN_ID_SET.has(id) || seenCustom.has(id)) { continue; }
				const color: AdeProjectTagColor = isValidProjectTagColor(entry.color) ? entry.color : 'sky';
				const icon = typeof entry.icon === 'string' && entry.icon.trim() ? entry.icon.trim() : 'tag';
				seenCustom.add(id);
				loadedCustom.push({ id, label, color, icon });
			}
		}
		this.customTags = loadedCustom;

		const validIds = new Set<string>([...BUILTIN_ID_SET, ...loadedCustom.map(t => t.id)]);
		const nextAssignments = new Map<string, string[]>();
		if (raw?.assignments && typeof raw.assignments === 'object') {
			for (const [key, list] of Object.entries(raw.assignments)) {
				if (!key || !Array.isArray(list)) { continue; }
				const cleaned: string[] = [];
				for (const item of list) {
					if (typeof item === 'string' && validIds.has(item) && !cleaned.includes(item)) {
						cleaned.push(item);
					}
				}
				if (cleaned.length > 0) {
					nextAssignments.set(key, cleaned);
				}
			}
		}
		this.assignments = nextAssignments;
	}

	private persist(): void {
		const assignmentsObj: Record<string, string[]> = {};
		for (const [key, tags] of this.assignments.entries()) {
			if (tags.length > 0) {
				assignmentsObj[key] = [...tags];
			}
		}
		const payload: IStoredProjectTagsState = {
			version: 1,
			customTags: this.customTags.map(t => ({ id: t.id, label: t.label, color: t.color, icon: t.icon })),
			assignments: assignmentsObj,
		};
		this.storageService.store(PROJECT_TAGS_STORAGE_KEY, payload, StorageScope.PROFILE, StorageTarget.USER);
	}

	getAllTags(): readonly IAdeProjectTag[] {
		const builtins: IAdeProjectTag[] = BUILTIN_PRESETS.map(p => ({
			id: p.id,
			label: adeBi(p.en, p.zh),
			icon: p.icon,
			color: p.color,
			builtin: true,
		}));
		const customs: IAdeProjectTag[] = this.customTags.map(c => ({
			id: c.id,
			label: c.label,
			icon: c.icon ?? 'tag',
			color: c.color,
			builtin: false,
		}));
		return [...builtins, ...customs];
	}

	getTag(idOrName: string): IAdeProjectTag | undefined {
		const trimmed = idOrName.trim();
		if (!trimmed) { return undefined; }
		const lower = trimmed.toLowerCase();
		const all = this.getAllTags();
		const exact = all.find(t => t.id === trimmed || t.id.toLowerCase() === lower || t.id === `custom:${lower}`);
		if (exact) { return exact; }
		const byBuiltinText = BUILTIN_PRESETS.find(p => p.en.toLowerCase() === lower || p.zh === trimmed);
		if (byBuiltinText) {
			return all.find(t => t.id === byBuiltinText.id);
		}
		return all.find(t => t.label.toLowerCase() === lower);
	}

	getTagIdsForProject(uri: URI): readonly string[] {
		const key = canonicalProjectTagUriKey(uri);
		return this.assignments.get(key) ?? [];
	}

	getTagsForProject(uri: URI): readonly IAdeProjectTag[] {
		const ids = this.getTagIdsForProject(uri);
		if (!ids.length) { return []; }
		const byId = new Map(this.getAllTags().map(t => [t.id, t]));
		const result: IAdeProjectTag[] = [];
		for (const id of ids) {
			const tag = byId.get(id);
			if (tag) { result.push(tag); }
		}
		return result;
	}

	hasTag(uri: URI, tagId: string): boolean {
		const resolved = this.getTag(tagId)?.id ?? tagId;
		return this.getTagIdsForProject(uri).includes(resolved);
	}

	isStarred(uri: URI): boolean {
		return this.hasTag(uri, 'star');
	}

	addTags(uris: readonly URI[], tagIds: readonly string[]): void {
		if (!uris.length || !tagIds.length) { return; }
		const resolvedIds: string[] = [];
		for (const raw of tagIds) {
			const tag = this.getTag(raw);
			if (!tag) { throw new Error(`Unknown project tag: ${raw}`); }
			if (!resolvedIds.includes(tag.id)) { resolvedIds.push(tag.id); }
		}
		let changed = false;
		for (const uri of uris) {
			const key = canonicalProjectTagUriKey(uri);
			const current = [...(this.assignments.get(key) ?? [])];
			let itemChanged = false;
			for (const id of resolvedIds) {
				if (!current.includes(id)) {
					if (id === 'star') {
						current.unshift(id);
					} else {
						current.push(id);
					}
					itemChanged = true;
				}
			}
			if (itemChanged) {
				this.assignments.set(key, current);
				changed = true;
			}
		}
		if (changed) {
			this.persist();
			this._onDidChangeTags.fire();
		}
	}

	removeTags(uris: readonly URI[], tagIds: readonly string[]): void {
		if (!uris.length || !tagIds.length) { return; }
		const toRemove = new Set<string>();
		for (const raw of tagIds) {
			const tag = this.getTag(raw);
			toRemove.add(tag ? tag.id : raw);
		}
		let changed = false;
		for (const uri of uris) {
			const key = canonicalProjectTagUriKey(uri);
			const current = this.assignments.get(key);
			if (!current?.length) { continue; }
			const next = current.filter(id => !toRemove.has(id));
			if (next.length !== current.length) {
				if (next.length > 0) {
					this.assignments.set(key, next);
				} else {
					this.assignments.delete(key);
				}
				changed = true;
			}
		}
		if (changed) {
			this.persist();
			this._onDidChangeTags.fire();
		}
	}

	toggleTag(uris: readonly URI[], tagId: string): boolean {
		const tag = this.getTag(tagId);
		if (!tag || !uris.length) { return false; }
		const allHave = uris.every(uri => this.hasTag(uri, tag.id));
		if (allHave) {
			this.removeTags(uris, [tag.id]);
			return false;
		}
		this.addTags(uris, [tag.id]);
		return true;
	}

	clearTags(uris: readonly URI[]): void {
		let changed = false;
		for (const uri of uris) {
			const key = canonicalProjectTagUriKey(uri);
			if (this.assignments.delete(key)) {
				changed = true;
			}
		}
		if (changed) {
			this.persist();
			this._onDidChangeTags.fire();
		}
	}

	createCustomTag(name: string, color: AdeProjectTagColor = 'sky', icon = 'tag'): IAdeProjectTag {
		const label = name.trim();
		if (!label) {
			throw new Error(adeBi('Tag name cannot be empty.', '标签名称不能为空。'));
		}
		const resolvedColor: AdeProjectTagColor = isValidProjectTagColor(color) ? color : 'sky';
		const resolvedIcon = icon.trim() || 'tag';
		const lowerLabel = label.toLowerCase();
		if (this.getAllTags().some(t => t.label.toLowerCase() === lowerLabel)) {
			throw new Error(adeBi('A tag with this name already exists.', '已存在同名标签。'));
		}
		const baseSlug = slugifyTagName(label);
		let id = `custom:${baseSlug}`;
		for (let n = 2; this.customTags.some(t => t.id === id); n++) {
			id = `custom:${baseSlug}-${n}`;
		}
		const created: IStoredCustomTag = { id, label, color: resolvedColor, icon: resolvedIcon };
		this.customTags = [...this.customTags, created];
		this.persist();
		this._onDidChangeTags.fire();
		return { id, label, color: resolvedColor, icon: resolvedIcon, builtin: false };
	}

	deleteCustomTag(idOrName: string): boolean {
		const tag = this.getTag(idOrName);
		if (!tag) {
			return false;
		}
		if (tag.builtin) {
			throw new Error(adeBi('Built-in tags cannot be deleted.', '内置标签不可删除。'));
		}
		this.customTags = this.customTags.filter(t => t.id !== tag.id);
		for (const [key, list] of [...this.assignments.entries()]) {
			const next = list.filter(id => id !== tag.id);
			if (next.length !== list.length) {
				if (next.length > 0) {
					this.assignments.set(key, next);
				} else {
					this.assignments.delete(key);
				}
			}
		}
		if (this._activeFilterTagId === tag.id) {
			this.setActiveFilterTag(undefined);
		}
		this.persist();
		this._onDidChangeTags.fire();
		return true;
	}

	setActiveFilterTag(tagId: string | undefined): void {
		const resolved = tagId ? this.getTag(tagId)?.id : undefined;
		if (tagId && !resolved) {
			throw new Error(`Unknown project tag: ${tagId}`);
		}
		if (this._activeFilterTagId === resolved) {
			return;
		}
		this._activeFilterTagId = resolved;
		this.filterActiveContext.set(Boolean(resolved));
		this._onDidChangeFilter.fire(resolved);
	}

	migrateCloudHostAlias(fromAlias: string, toAlias: string): number {
		const fromLower = fromAlias.trim().toLowerCase();
		const toLower = toAlias.trim().toLowerCase();
		if (!fromLower || !toLower || fromLower === toLower) { return 0; }
		let migrated = 0;
		const next = new Map<string, string[]>();
		for (const [key, tags] of this.assignments.entries()) {
			let targetKey = key;
			try {
				const parsed = URI.parse(key);
				if (parsed.scheme === AEXUS_SSH_SCHEME && parsed.authority.toLowerCase() === fromLower) {
					targetKey = canonicalProjectTagUriKey(parsed.with({ authority: toLower }));
					migrated++;
				}
			} catch {
				// Keep unparseable keys untouched
			}
			const existing = next.get(targetKey) ?? [];
			const merged = [...existing];
			for (const tagId of tags) {
				if (!merged.includes(tagId)) { merged.push(tagId); }
			}
			next.set(targetKey, merged);
		}
		if (migrated > 0) {
			this.assignments = next;
			this.persist();
			this._onDidChangeTags.fire();
		}
		return migrated;
	}
}

export function renderProjectTagsStrip(
	container: HTMLElement,
	uri: URI,
	tagsService: IAdeProjectTagsService,
): IDisposable {
	const store = new DisposableStore();
	const strip = append(container, $('span.ade-project-tags-strip'));
	const render = () => {
		clearNode(strip);
		const tags = tagsService.getTagsForProject(uri);
		if (!tags.length) {
			strip.hidden = true;
			strip.removeAttribute('title');
			return;
		}
		strip.hidden = false;
		strip.title = tags.map(t => t.label).join(' · ');

		const starTag = tags.find(t => t.id === 'star');
		if (starTag) {
			const starBtn = append(strip, $('span.ade-project-tag-star.codicon.codicon-star-full', {
				role: 'button',
				title: adeBi('Starred project (click to unstar)', '星标项目（点击取消星标）'),
				'aria-label': adeBi('Unstar project', '取消项目星标'),
			}));
			starBtn.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
			starBtn.onclick = e => {
				e.preventDefault();
				e.stopPropagation();
				tagsService.toggleTag([uri], 'star');
			};
		}

		const otherTags = tags.filter(t => t.id !== 'star');
		const visible = otherTags.slice(0, 2);
		for (const tag of visible) {
			const pill = append(strip, $(`span.ade-project-tag-pill.ade-tag-color-${tag.color}`, {
				title: tag.label,
			}));
			append(pill, $('span.ade-project-tag-dot', { 'aria-hidden': 'true' }));
			append(pill, $('span.ade-project-tag-pill-label', {}, tag.label));
		}
		if (otherTags.length > visible.length) {
			const overflow = otherTags.length - visible.length;
			append(strip, $('span.ade-project-tag-more', {
				title: otherTags.slice(visible.length).map(t => t.label).join(' · '),
			}, `+${overflow}`));
		}
	};
	render();
	store.add(tagsService.onDidChangeTags(render));
	store.add({ dispose: () => strip.remove() });
	return store;
}

let activeTagPopover: DisposableStore | undefined;

export function promptCreateProjectTag(
	anchor: HTMLElement | undefined,
	tagsService: IAdeProjectTagsService,
	assignToUris?: readonly URI[],
): void {
	if (activeTagPopover) {
		activeTagPopover.dispose();
		activeTagPopover = undefined;
	}
	const win = anchor ? getWindow(anchor) : mainWindow;
	const doc = win.document;
	if (!doc.body) { return; }

	const store = new DisposableStore();
	activeTagPopover = store;

	const popover = append(doc.body, $('.ade-tag-create-popover', {
		role: 'dialog',
		'aria-label': adeBi('New project tag', '新建项目标签'),
	}));
	const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : undefined;
	const top = Math.max(8, Math.min(Math.round((rect && rect.height ? rect.bottom : 64) + 6), Math.max(8, win.innerHeight - 150)));
	const left = Math.max(8, Math.min(Math.round(rect && rect.width ? rect.left : 16), Math.max(8, win.innerWidth - 248)));
	popover.style.top = `${top}px`;
	popover.style.left = `${left}px`;

	append(popover, $('label.ade-tag-create-title', {}, adeBi('New project tag', '新建项目标签')));
	const input = append(popover, $('input.ade-tag-create-input', {
		type: 'text',
		placeholder: adeBi('Tag name…', '输入标签名称…'),
		'aria-label': adeBi('Tag name', '标签名称'),
	})) as HTMLInputElement;

	let selectedColor: AdeProjectTagColor = 'sky';
	const palette = append(popover, $('.ade-tag-create-palette', { role: 'radiogroup', 'aria-label': adeBi('Tag color', '标签颜色') }));
	const swatchButtons: HTMLButtonElement[] = [];
	const updateSwatches = () => {
		for (let i = 0; i < swatchButtons.length; i++) {
			const active = ADE_PROJECT_TAG_COLORS[i] === selectedColor;
			swatchButtons[i].classList.toggle('is-selected', active);
			swatchButtons[i].setAttribute('aria-checked', String(active));
		}
	};
	for (const color of ADE_PROJECT_TAG_COLORS) {
		const swatch = append(palette, $(`button.ade-tag-swatch.ade-tag-color-${color}`, {
			type: 'button',
			role: 'radio',
			title: color,
			'aria-label': color,
			'aria-checked': String(color === selectedColor),
		})) as HTMLButtonElement;
		swatch.onmousedown = e => e.preventDefault();
		swatch.onclick = e => {
			EventHelper.stop(e, true);
			selectedColor = color;
			updateSwatches();
			input.focus();
		};
		swatchButtons.push(swatch);
	}
	updateSwatches();

	const errorEl = append(popover, $('.ade-tag-create-error'));
	errorEl.hidden = true;

	const actionsRow = append(popover, $('.ade-tag-create-actions'));
	const cancelBtn = append(actionsRow, $('button.ade-tag-create-btn', { type: 'button' }, adeBi('Cancel', '取消')));
	const saveBtn = append(actionsRow, $('button.ade-tag-create-btn.primary', { type: 'button' }, adeBi('Create', '创建')));

	let closed = false;
	const close = () => {
		if (closed) { return; }
		closed = true;
		if (activeTagPopover === store) {
			activeTagPopover = undefined;
		}
		store.dispose();
	};
	const validate = (raw: string): string | undefined => {
		const trimmed = raw.trim();
		if (!trimmed) { return adeBi('Tag name cannot be empty.', '标签名称不能为空。'); }
		if (tagsService.getAllTags().some(t => t.label.toLowerCase() === trimmed.toLowerCase())) {
			return adeBi('A tag with this name already exists.', '已存在同名标签。');
		}
		return undefined;
	};
	const updateValidation = (): string | undefined => {
		const err = validate(input.value);
		errorEl.textContent = err ?? '';
		errorEl.hidden = !err;
		input.classList.toggle('is-invalid', Boolean(err));
		return err;
	};
	const commit = () => {
		const err = updateValidation();
		if (err) {
			input.focus();
			return;
		}
		try {
			const created = tagsService.createCustomTag(input.value.trim(), selectedColor);
			if (assignToUris?.length) {
				tagsService.addTags(assignToUris, [created.id]);
			}
			close();
		} catch (error) {
			errorEl.textContent = error instanceof Error ? error.message : String(error);
			errorEl.hidden = false;
			input.classList.add('is-invalid');
		}
	};

	cancelBtn.onclick = e => { EventHelper.stop(e, true); close(); };
	saveBtn.onclick = e => { EventHelper.stop(e, true); commit(); };
	store.add(addDisposableListener(input, EventType.INPUT, () => { updateValidation(); }));
	store.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
		e.stopPropagation();
		if (e.isComposing || e.keyCode === 229) { return; }
		if (e.key === 'Enter') {
			EventHelper.stop(e, true);
			commit();
		} else if (e.key === 'Escape') {
			EventHelper.stop(e, true);
			close();
		}
	}));
	store.add(addDisposableListener(doc, EventType.MOUSE_DOWN, e => {
		const target = e.target;
		const isDomNode = Boolean(target && typeof (target as Node).nodeType === 'number');
		if (!closed && (!isDomNode || !popover.contains(target as Node))) {
			close();
		}
	}, true));
	store.add({ dispose: () => popover.remove() });

	win.requestAnimationFrame(() => {
		if (closed || !input.isConnected) { return; }
		input.focus({ preventScroll: true });
	});
}

export function buildProjectTagSubmenuActions(
	uris: readonly URI[],
	tagsService: IAdeProjectTagsService,
	anchor?: HTMLElement,
): IAction[] {
	const allTags = tagsService.getAllTags();
	const builtins = allTags.filter(t => t.builtin);
	const customs = allTags.filter(t => !t.builtin);
	const hasAnyTag = uris.some(uri => tagsService.getTagIdsForProject(uri).length > 0);

	const toToggleAction = (tag: IAdeProjectTag) => toAction({
		id: `ade.projectTag.toggle.${tag.id}`,
		label: tag.label,
		checked: uris.length > 0 && uris.every(uri => tagsService.hasTag(uri, tag.id)),
		run: () => { tagsService.toggleTag(uris, tag.id); },
	});

	return Separator.join(
		builtins.map(toToggleAction),
		customs.map(toToggleAction),
		[
			toAction({
				id: 'ade.projectTag.create',
				label: adeBi('New Tag…', '新建标签…'),
				run: () => { promptCreateProjectTag(anchor, tagsService, uris); },
			}),
			toAction({
				id: 'ade.projectTag.clear',
				label: adeBi('Clear Tags', '清除标签'),
				enabled: hasAnyTag,
				run: () => { tagsService.clearTags(uris); },
			}),
		],
	);
}

export function showProjectTagFilterMenu(
	anchor: HTMLElement,
	contextMenuService: IContextMenuService,
	tagsService: IAdeProjectTagsService,
	projectUris: readonly URI[],
): void {
	const activeId = tagsService.activeFilterTagId;
	const allTags = tagsService.getAllTags();
	const builtins = allTags.filter(t => t.builtin);
	const customs = allTags.filter(t => !t.builtin);

	const countFor = (tagId: string) => projectUris.filter(uri => tagsService.hasTag(uri, tagId)).length;
	const toFilterAction = (tag: IAdeProjectTag) => {
		const count = countFor(tag.id);
		return toAction({
			id: `ade.projectTag.filter.${tag.id}`,
			label: `${tag.label}  ·  ${count}`,
			checked: activeId === tag.id,
			run: () => {
				tagsService.setActiveFilterTag(activeId === tag.id ? undefined : tag.id);
			},
		});
	};

	const managementActions: IAction[] = [
		toAction({
			id: 'ade.projectTag.filter.create',
			label: adeBi('New Tag…', '新建标签…'),
			run: () => { promptCreateProjectTag(anchor, tagsService); },
		}),
	];
	if (customs.length > 0) {
		managementActions.push(new SubmenuAction(
			'ade.projectTag.filter.deleteCustom',
			adeBi('Delete Custom Tag', '删除自定义标签'),
			customs.map(tag => toAction({
				id: `ade.projectTag.delete.${tag.id}`,
				label: tag.label,
				run: () => { tagsService.deleteCustomTag(tag.id); },
			})),
		));
	}

	contextMenuService.showContextMenu({
		getAnchor: () => anchor,
		getActions: () => Separator.join(
			[toAction({
				id: 'ade.projectTag.filter.all',
				label: `${adeBi('All Projects', '全部项目')}  ·  ${projectUris.length}`,
				checked: !activeId,
				run: () => { tagsService.setActiveFilterTag(undefined); },
			})],
			builtins.map(toFilterAction),
			customs.map(toFilterAction),
			managementActions,
		),
	});
}

export interface IProjectTagFilterBannerHandle extends IDisposable {
	readonly banner: HTMLElement;
	readonly emptyFilter: HTMLElement;
	readonly update: (visibleCount: number, totalCount: number, suppressed?: boolean) => void;
}

export function createProjectTagFilterBanner(
	parent: HTMLElement,
	tagsService: IAdeProjectTagsService,
): IProjectTagFilterBannerHandle {
	const store = new DisposableStore();
	const banner = append(parent, $('.ade-tag-filter-banner'));
	banner.hidden = true;

	const dotEl = append(banner, $('span.ade-tag-filter-dot', { 'aria-hidden': 'true' }));
	const labelEl = append(banner, $('span.ade-tag-filter-label'));
	const countEl = append(banner, $('span.ade-tag-filter-count'));
	const clearBtn = append(banner, $('button.ade-tag-filter-clear.codicon.codicon-close', {
		type: 'button',
		title: adeBi('Clear tag filter', '清除标签筛选'),
		'aria-label': adeBi('Clear tag filter', '清除标签筛选'),
	}));
	store.add(addDisposableListener(clearBtn, EventType.CLICK, e => {
		EventHelper.stop(e, true);
		tagsService.setActiveFilterTag(undefined);
	}));

	const emptyFilter = append(parent, $('.ade-tag-filter-empty'));
	emptyFilter.hidden = true;
	const emptyText = append(emptyFilter, $('.ade-tag-filter-empty-text'));
	const showAllBtn = append(emptyFilter, $('button.ade-tag-filter-show-all', { type: 'button' }, adeBi('Show All', '显示全部')));
	store.add(addDisposableListener(showAllBtn, EventType.CLICK, e => {
		EventHelper.stop(e, true);
		tagsService.setActiveFilterTag(undefined);
	}));

	const update = (visibleCount: number, totalCount: number, suppressed = false) => {
		const activeId = suppressed ? undefined : tagsService.activeFilterTagId;
		const tag = activeId ? tagsService.getTag(activeId) : undefined;
		if (!tag) {
			banner.hidden = true;
			emptyFilter.hidden = true;
			return;
		}
		banner.hidden = false;
		dotEl.className = `ade-tag-filter-dot ade-tag-color-${tag.color}`;
		labelEl.textContent = tag.label;
		countEl.textContent = `(${visibleCount})`;
		emptyFilter.hidden = !(totalCount > 0 && visibleCount === 0);
		if (!emptyFilter.hidden) {
			emptyText.textContent = adeBi(`No projects tagged "${tag.label}"`, `没有标记为“${tag.label}”的项目`);
		}
	};

	store.add({
		dispose: () => {
			banner.remove();
			emptyFilter.remove();
		},
	});

	return {
		banner,
		emptyFilter,
		update,
		dispose: () => store.dispose(),
	};
}
