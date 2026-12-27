/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/adeProjectTags.css';
import { $, addDisposableListener, append, clearNode, EventHelper, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { IAction, Separator, toAction } from '../../../../base/common/actions.js';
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

export const ADE_PROJECT_TAG_ICONS = [
	'star-full',
	'flame',
	'rocket',
	'ruby',
	'beaker',
	'briefcase',
	'home',
	'archive',
	'flag',
	'heart',
	'bolt',
	'bookmark',
	'tag',
] as const;

export type AdeProjectTagIconId = typeof ADE_PROJECT_TAG_ICONS[number];

const SVG_NS = 'http://www.w3.org/2000/svg';

interface ITagIconPathSpec {
	readonly d: string;
	readonly fillRule?: 'evenodd' | 'nonzero';
	readonly highlightD?: string;
}

const TAG_ICON_PATHS: Record<AdeProjectTagIconId, ITagIconPathSpec> = {
	'star-full': {
		d: 'M8 1.25l2.06 4.18 4.61.67-3.34 3.25.79 4.6L8 11.78l-4.12 2.17.79-4.6L1.33 6.1l4.61-.67L8 1.25z',
	},
	'flame': {
		d: 'M8.55 1.2c.25 2.15-.95 3.35-1.85 4.4-.75.88-1.45 1.7-1.45 3.05 0 1.45 1.15 2.55 2.75 2.55 1.65 0 2.75-1.15 2.75-2.75 0-.8-.25-1.45-.65-2.05.95.55 2.4 1.9 2.4 4.05 0 2.55-2 4.35-4.5 4.35S3.5 12.95 3.5 10.3c0-2.5 1.65-4.25 2.85-5.6 1-1.15 1.95-2.1 2.2-3.5z',
	},
	'rocket': {
		d: 'M13.85 2.15c-2.6.15-5.05 1.2-6.85 3L5.65 6.5l-2.2-.35a.7.7 0 0 0-.62.2L1.55 7.63a.5.5 0 0 0 .2.83l2.2.72 1.87 1.87.72 2.2a.5.5 0 0 0 .83.2l1.28-1.28a.7.7 0 0 0 .2-.62l-.35-2.2 1.35-1.35c1.8-1.8 2.85-4.25 3-6.85a.35.35 0 0 0-.35-.35zM10.1 5.9a1.15 1.15 0 1 1 0 2.3 1.15 1.15 0 0 1 0-2.3zM3.1 11.1c-.95.65-1.3 1.85-1.35 2.85 1-.05 2.2-.4 2.85-1.35l-1.5-1.5z',
		fillRule: 'evenodd',
	},
	'ruby': {
		d: 'M4.1 2.3h7.8l2.8 3.6L8 14 1.3 5.9l2.8-3.6z',
		highlightD: 'M4.7 3.4h6.6l1.7 2.2H3l1.7-2.2zM8 12.3L4.4 6.6h7.2L8 12.3z',
	},
	'beaker': {
		d: 'M5.8 1.8h4.4a.6.6 0 1 1 0 1.2h-.6v2.75l3.55 5.95A1.8 1.8 0 0 1 11.6 14.4H4.4a1.8 1.8 0 0 1-1.55-2.7L6.4 5.75V3h-.6a.6.6 0 1 1 0-1.2zm.9 6.8l-1.8 3.1a.6.6 0 0 0 .52.9h5.16a.6.6 0 0 0 .52-.9L9.3 8.6H6.7z',
		fillRule: 'evenodd',
	},
	'briefcase': {
		d: 'M6.2 2.2h3.6c.77 0 1.4.63 1.4 1.4v.9h1.9c.88 0 1.6.72 1.6 1.6v6.2c0 .88-.72 1.6-1.6 1.6H2.9c-.88 0-1.6-.72-1.6-1.6V6.1c0-.88.72-1.6 1.6-1.6h1.9v-.9c0-.77.63-1.4 1.4-1.4zm0 1.2a.2.2 0 0 0-.2.2v.9h4v-.9a.2.2 0 0 0-.2-.2H6.2zM2.5 8.1v.9h4.2v-.8h2.6v.8h4.2v-.9H2.5z',
		fillRule: 'evenodd',
	},
	'home': {
		d: 'M8 1.7L1.6 7.15a.65.65 0 0 0 .42 1.15h1.28v5.1c0 .55.45 1 1 1h2.45v-3.5h2.5v3.5h2.45c.55 0 1-.45 1-1V8.3h1.28a.65.65 0 0 0 .42-1.15L8 1.7z',
	},
	'archive': {
		d: 'M2.2 2.4h11.6c.66 0 1.2.54 1.2 1.2v1.6c0 .55-.37 1.02-.88 1.16v6.24c0 .77-.63 1.4-1.4 1.4H3.28c-.77 0-1.4-.63-1.4-1.4V6.36A1.2 1.2 0 0 1 1 5.2V3.6c0-.66.54-1.2 1.2-1.2zm.9 4.2v5.8c0 .22.18.4.4.4h9c.22 0 .4-.18.4-.4V6.6H3.1zm2.8 1.6h4.2a.6.6 0 1 1 0 1.2H5.9a.6.6 0 1 1 0-1.2z',
		fillRule: 'evenodd',
	},
	'flag': {
		d: 'M3.4 1.9a.7.7 0 0 1 .7.7v.65h7.9a.6.6 0 0 1 .5 1.03L10.7 6.6l1.8 2.32a.6.6 0 0 1-.5 1.03H4.1v4.15a.7.7 0 1 1-1.4 0V2.6a.7.7 0 0 1 .7-.7z',
	},
	'heart': {
		d: 'M8 14.1C8 14.1 1.9 10.35 1.9 6.05 1.9 3.75 3.7 2 5.9 2 7.1 2 8 2.7 8 3.65 8 2.7 8.9 2 10.1 2 12.3 2 14.1 3.75 14.1 6.05 14.1 10.35 8 14.1 8 14.1z',
	},
	'bolt': {
		d: 'M9.2 1.4L3.1 8.9a.45.45 0 0 0 .35.73h3.75l-.85 4.85a.45.45 0 0 0 .79.37L13 7.1a.45.45 0 0 0-.35-.73H8.9l.95-4.6a.45.45 0 0 0-.65-.37z',
	},
	'bookmark': {
		d: 'M4.2 1.8h7.6c.77 0 1.4.63 1.4 1.4v11.1a.45.45 0 0 1-.73.35L8 11.15l-4.47 3.5a.45.45 0 0 1-.73-.35V3.2c0-.77.63-1.4 1.4-1.4z',
	},
	'tag': {
		d: 'M2.4 2.4h4.7c.42 0 .83.17 1.13.47l5.3 5.3a1.4 1.4 0 0 1 0 1.98l-3.38 3.38a1.4 1.4 0 0 1-1.98 0l-5.3-5.3A1.6 1.6 0 0 1 2.4 7.1V2.4zm2.6 1.7a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2z',
		fillRule: 'evenodd',
	},
};

function resolveTagIconId(rawIcon: string | undefined): AdeProjectTagIconId {
	const trimmed = rawIcon?.trim().toLowerCase() ?? '';
	if (trimmed === 'star') {
		return 'star-full';
	}
	if ((ADE_PROJECT_TAG_ICONS as readonly string[]).includes(trimmed)) {
		return trimmed as AdeProjectTagIconId;
	}
	return 'tag';
}

export function createProjectTagIconElement(
	iconId: string | undefined,
	color: AdeProjectTagColor,
	sizePx = 14,
	ownerDocument?: Document,
): HTMLElement {
	const resolved = resolveTagIconId(iconId);
	const spec = TAG_ICON_PATHS[resolved];
	const doc = ownerDocument ?? mainWindow.document;

	const wrap = doc.createElement('span');
	wrap.className = `ade-tag-svg-icon ade-tag-color-${color}`;
	wrap.dataset.tagIcon = resolved;
	wrap.setAttribute('aria-hidden', 'true');

	const svg = doc.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', '0 0 16 16');
	svg.setAttribute('width', String(sizePx));
	svg.setAttribute('height', String(sizePx));
	svg.setAttribute('aria-hidden', 'true');
	svg.setAttribute('focusable', 'false');

	const path = doc.createElementNS(SVG_NS, 'path');
	path.setAttribute('d', spec.d);
	path.setAttribute('fill', 'currentColor');
	if (spec.fillRule) {
		path.setAttribute('fill-rule', spec.fillRule);
	}
	svg.appendChild(path);

	if (spec.highlightD) {
		const highlight = doc.createElementNS(SVG_NS, 'path');
		highlight.setAttribute('d', spec.highlightD);
		highlight.setAttribute('fill', '#ffffff');
		highlight.setAttribute('fill-opacity', '0.28');
		svg.appendChild(highlight);
	}

	wrap.appendChild(svg);
	return wrap;
}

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

		const ordered = [
			...tags.filter(t => t.id === 'star'),
			...tags.filter(t => t.id !== 'star'),
		];
		const visible = ordered.slice(0, 4);
		for (const tag of visible) {
			const isStar = tag.id === 'star';
			const tooltip = isStar
				? adeBi('Starred (click to unstar)', '星标（点击取消星标）')
				: adeBi(`${tag.label} (click to edit tags)`, `${tag.label}（点击编辑标签）`);
			const iconBtn = append(strip, $(`span.ade-project-tag-icon-btn.ade-tag-color-${tag.color}${isStar ? '.is-star' : ''}`, {
				role: 'button',
				title: tooltip,
				'aria-label': tooltip,
				'data-tag-id': tag.id,
			}));
			iconBtn.appendChild(createProjectTagIconElement(tag.icon, tag.color, 13, strip.ownerDocument));
			iconBtn.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
			iconBtn.onclick = e => {
				e.preventDefault();
				e.stopPropagation();
				if (isStar) {
					tagsService.toggleTag([uri], 'star');
				} else {
					openProjectTagPickerPopover(iconBtn, [uri], tagsService);
				}
			};
		}
		if (ordered.length > visible.length) {
			const overflow = ordered.length - visible.length;
			const moreBtn = append(strip, $('span.ade-project-tag-more', {
				role: 'button',
				title: ordered.slice(visible.length).map(t => t.label).join(' · '),
			}, `+${overflow}`));
			moreBtn.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
			moreBtn.onclick = e => {
				e.preventDefault();
				e.stopPropagation();
				openProjectTagPickerPopover(moreBtn, [uri], tagsService);
			};
		}
	};
	render();
	store.add(tagsService.onDidChangeTags(render));
	store.add({ dispose: () => strip.remove() });
	return store;
}

export type ProjectTagPopoverAnchor =
	| HTMLElement
	| { readonly x: number; readonly y: number }
	| { readonly posx: number; readonly posy: number }
	| undefined;

let activeTagPopover: DisposableStore | undefined;

function disposeActiveTagPopover(): void {
	if (activeTagPopover) {
		activeTagPopover.dispose();
		activeTagPopover = undefined;
	}
}

function resolvePopoverHost(anchor: ProjectTagPopoverAnchor, doc: Document): HTMLElement | undefined {
	if (isHTMLElement(anchor)) {
		const closest = anchor.closest('.monaco-workbench');
		if (isHTMLElement(closest)) {
			return closest;
		}
	}
	if (isHTMLElement(doc.activeElement)) {
		const activeWorkbench = doc.activeElement.closest('.monaco-workbench');
		if (isHTMLElement(activeWorkbench)) {
			return activeWorkbench;
		}
	}
	if (doc.body) {
		for (const child of Array.from(doc.body.children)) {
			if (isHTMLElement(child) && child.classList.contains('monaco-workbench')) {
				return child;
			}
		}
		return doc.body;
	}
	return undefined;
}

function mountTopLayerPopover(
	host: HTMLElement,
	popover: HTMLElement,
	store: DisposableStore,
): void {
	popover.setAttribute('popover', 'manual');
	host.appendChild(popover);
	try {
		(popover as HTMLElement & { showPopover?: () => void }).showPopover?.();
	} catch {
		// Fall back to fixed positioning in environments without Popover API support.
	}
	store.add({
		dispose: () => {
			try {
				(popover as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
			} catch {
				// Ignore if already hidden or detached.
			}
			popover.remove();
		}
	});
}

function isEventInsidePopover(e: MouseEvent, popover: HTMLElement): boolean {
	if (typeof e.composedPath === 'function' && e.composedPath().includes(popover)) {
		return true;
	}
	const target = e.target;
	return Boolean(target && typeof (target as Node).nodeType === 'number' && popover.contains(target as Node));
}

function reclampTagPopover(popover: HTMLElement, win: Window): void {
	const rect = popover.getBoundingClientRect();
	if (!rect.width || !rect.height) {
		return;
	}
	const maxLeft = Math.max(8, win.innerWidth - rect.width - 8);
	const maxTop = Math.max(8, win.innerHeight - rect.height - 8);
	popover.style.left = `${Math.max(8, Math.min(Math.round(rect.left), maxLeft))}px`;
	popover.style.top = `${Math.max(8, Math.min(Math.round(rect.top), maxTop))}px`;
}

function positionTagPopover(
	popover: HTMLElement,
	anchor: ProjectTagPopoverAnchor,
	win: Window,
	estimatedWidth: number,
	estimatedHeight: number,
): void {
	let rawLeft = 16;
	let rawTop = 64;
	if (isHTMLElement(anchor) && anchor.isConnected) {
		const rect = anchor.getBoundingClientRect();
		rawLeft = rect.width ? rect.left : 16;
		rawTop = rect.height ? rect.bottom + 6 : 64;
	} else if (anchor && !isHTMLElement(anchor)) {
		const point = anchor as { readonly x?: unknown; readonly y?: unknown; readonly posx?: unknown; readonly posy?: unknown };
		if (typeof point.x === 'number' && typeof point.y === 'number') {
			rawLeft = point.x;
			rawTop = point.y + 4;
		} else if (typeof point.posx === 'number' && typeof point.posy === 'number') {
			rawLeft = point.posx;
			rawTop = point.posy + 4;
		}
	}
	const maxLeft = Math.max(8, win.innerWidth - estimatedWidth - 8);
	const maxTop = Math.max(8, win.innerHeight - estimatedHeight - 8);
	popover.style.left = `${Math.max(8, Math.min(Math.round(rawLeft), maxLeft))}px`;
	popover.style.top = `${Math.max(8, Math.min(Math.round(rawTop), maxTop))}px`;
}

function renderCustomTagCreatorForm(
	container: HTMLElement,
	store: DisposableStore,
	tagsService: IAdeProjectTagsService,
	options: {
		readonly assignToUris?: readonly URI[];
		readonly onCreated: (tag: IAdeProjectTag) => void;
		readonly onCancel: () => void;
	},
): HTMLInputElement {
	const doc = container.ownerDocument;
	const form = append(container, $('.ade-tag-create-form'));

	const input = append(form, $('input.ade-tag-create-input', {
		type: 'text',
		placeholder: adeBi('Tag name…', '输入标签名称…'),
		'aria-label': adeBi('Tag name', '标签名称'),
	})) as HTMLInputElement;

	let selectedColor: AdeProjectTagColor = 'sky';
	let selectedIcon: AdeProjectTagIconId = 'flag';

	const iconGrid = append(form, $('.ade-tag-icon-grid', {
		role: 'radiogroup',
		'aria-label': adeBi('Tag icon', '标签图标'),
	}));
	const iconButtons: Array<{ icon: AdeProjectTagIconId; btn: HTMLButtonElement }> = [];
	const updateIconGrid = () => {
		for (const item of iconButtons) {
			const active = item.icon === selectedIcon;
			item.btn.className = `ade-tag-icon-choice ade-tag-color-${selectedColor}${active ? ' is-selected' : ''}`;
			item.btn.setAttribute('aria-checked', String(active));
			clearNode(item.btn);
			item.btn.appendChild(createProjectTagIconElement(item.icon, selectedColor, 15, doc));
		}
	};
	for (const iconId of ADE_PROJECT_TAG_ICONS) {
		const btn = append(iconGrid, $('button.ade-tag-icon-choice', {
			type: 'button',
			role: 'radio',
			title: iconId,
			'aria-label': iconId,
			'data-icon-choice': iconId,
		})) as HTMLButtonElement;
		btn.onmousedown = e => e.preventDefault();
		btn.onclick = e => {
			EventHelper.stop(e, true);
			selectedIcon = iconId;
			updateIconGrid();
			input.focus();
		};
		iconButtons.push({ icon: iconId, btn });
	}

	const palette = append(form, $('.ade-tag-create-palette', {
		role: 'radiogroup',
		'aria-label': adeBi('Tag color', '标签颜色'),
	}));
	const swatchButtons: HTMLButtonElement[] = [];
	const updateSwatches = () => {
		for (let i = 0; i < swatchButtons.length; i++) {
			const active = ADE_PROJECT_TAG_COLORS[i] === selectedColor;
			swatchButtons[i].classList.toggle('is-selected', active);
			swatchButtons[i].setAttribute('aria-checked', String(active));
		}
		updateIconGrid();
	};
	for (const color of ADE_PROJECT_TAG_COLORS) {
		const swatch = append(palette, $(`button.ade-tag-swatch.ade-tag-color-${color}`, {
			type: 'button',
			role: 'radio',
			title: color,
			'aria-label': color,
			'aria-checked': String(color === selectedColor),
			'data-color-choice': color,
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

	const errorEl = append(form, $('.ade-tag-create-error'));
	errorEl.hidden = true;

	const actionsRow = append(form, $('.ade-tag-create-actions'));
	const cancelBtn = append(actionsRow, $('button.ade-tag-create-btn', { type: 'button' }, adeBi('Cancel', '取消')));
	const saveBtn = append(actionsRow, $('button.ade-tag-create-btn.primary', { type: 'button' }, adeBi('Create', '创建')));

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
			const created = tagsService.createCustomTag(input.value.trim(), selectedColor, selectedIcon);
			if (options.assignToUris?.length) {
				tagsService.addTags(options.assignToUris, [created.id]);
			}
			options.onCreated(created);
		} catch (error) {
			errorEl.textContent = error instanceof Error ? error.message : String(error);
			errorEl.hidden = false;
			input.classList.add('is-invalid');
		}
	};

	cancelBtn.onclick = e => { EventHelper.stop(e, true); options.onCancel(); };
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
			options.onCancel();
		}
	}));

	return input;
}

export function openProjectTagPickerPopover(
	anchor: ProjectTagPopoverAnchor,
	uris: readonly URI[],
	tagsService: IAdeProjectTagsService,
): IDisposable {
	disposeActiveTagPopover();
	const win = isHTMLElement(anchor) ? getWindow(anchor) : mainWindow;
	const doc = win.document;
	const store = new DisposableStore();
	const host = resolvePopoverHost(anchor, doc);
	if (!host) { return store; }

	activeTagPopover = store;

	const popover = $('.ade-tag-picker-popover', {
		role: 'dialog',
		'aria-label': adeBi('Project Tags', '项目标签'),
	});
	mountTopLayerPopover(host, popover, store);
	positionTagPopover(popover, anchor, win, 272, 320);

	const header = append(popover, $('.ade-tag-picker-header'));
	append(header, $('span.ade-tag-picker-title', {}, adeBi('Project Tags', '项目标签')));
	const newBtn = append(header, $('button.ade-tag-picker-new-btn', {
		type: 'button',
		title: adeBi('New custom tag', '新建自定义标签'),
	}, adeBi('+ New', '+ 新建'))) as HTMLButtonElement;

	const grid = append(popover, $('.ade-tag-picker-grid'));
	const creatorHost = append(popover, $('.ade-tag-picker-creator'));
	creatorHost.hidden = true;
	const creatorStore = store.add(new DisposableStore());

	const footer = append(popover, $('.ade-tag-picker-footer'));
	const clearBtn = append(footer, $('button.ade-tag-picker-footer-btn', { type: 'button' }, adeBi('Clear Tags', '清除标签'))) as HTMLButtonElement;
	const doneBtn = append(footer, $('button.ade-tag-picker-footer-btn.primary', { type: 'button' }, adeBi('Done', '完成'))) as HTMLButtonElement;

	let closed = false;
	const close = () => {
		if (closed) { return; }
		closed = true;
		if (activeTagPopover === store) {
			activeTagPopover = undefined;
		}
		store.dispose();
	};

	interface IPickerCardEntry {
		readonly card: HTMLButtonElement;
		readonly checkEl: HTMLElement;
	}
	let renderedTagSignature = '';
	const cardEntries = new Map<string, IPickerCardEntry>();

	const renderGrid = () => {
		const allTags = tagsService.getAllTags();
		const hasAnyTag = uris.some(uri => tagsService.getTagIdsForProject(uri).length > 0);
		clearBtn.disabled = !hasAnyTag;

		const nextSignature = allTags
			.map(t => `${t.id}\0${t.label}\0${t.color}\0${t.icon}\0${t.builtin ? '1' : '0'}`)
			.join('\n');
		if (nextSignature !== renderedTagSignature) {
			renderedTagSignature = nextSignature;
			cardEntries.clear();
			clearNode(grid);
			for (const tag of allTags) {
				const card = append(grid, $(`button.ade-tag-picker-card.ade-tag-color-${tag.color}`, {
					type: 'button',
					'aria-pressed': 'false',
					'data-tag-id': tag.id,
					title: tag.label,
				})) as HTMLButtonElement;
				const badge = append(card, $(`span.ade-tag-picker-icon-badge.ade-tag-color-${tag.color}`));
				badge.appendChild(createProjectTagIconElement(tag.icon, tag.color, 16, doc));
				append(card, $('span.ade-tag-picker-card-label', {}, tag.label));
				const checkEl = append(card, $('span.ade-tag-picker-check.codicon.codicon-check', { 'aria-hidden': 'true' }));
				checkEl.hidden = true;
				if (!tag.builtin) {
					const delBtn = append(card, $('span.ade-tag-picker-delete.codicon.codicon-close', {
						role: 'button',
						title: adeBi(`Delete "${tag.label}"`, `删除“${tag.label}”`),
						'aria-label': adeBi(`Delete "${tag.label}"`, `删除“${tag.label}”`),
					}));
					delBtn.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
					delBtn.onclick = e => {
						EventHelper.stop(e, true);
						tagsService.deleteCustomTag(tag.id);
					};
				}
				card.onmousedown = e => e.preventDefault();
				card.onclick = e => {
					EventHelper.stop(e, true);
					tagsService.toggleTag(uris, tag.id);
				};
				cardEntries.set(tag.id, { card, checkEl });
			}
		}

		for (const tag of allTags) {
			const entry = cardEntries.get(tag.id);
			if (!entry) { continue; }
			const isActive = uris.length > 0 && uris.every(uri => tagsService.hasTag(uri, tag.id));
			entry.card.classList.toggle('is-active', isActive);
			entry.card.setAttribute('aria-pressed', String(isActive));
			entry.checkEl.hidden = !isActive;
		}
	};

	let creatorOpen = false;
	const setCreatorVisible = (visible: boolean) => {
		creatorOpen = visible;
		creatorStore.clear();
		clearNode(creatorHost);
		creatorHost.hidden = !visible;
		newBtn.classList.toggle('is-open', visible);
		if (visible) {
			const input = renderCustomTagCreatorForm(creatorHost, creatorStore, tagsService, {
				assignToUris: uris,
				onCreated: () => {
					setCreatorVisible(false);
					renderGrid();
				},
				onCancel: () => setCreatorVisible(false),
			});
			win.requestAnimationFrame(() => {
				if (!closed && input.isConnected) {
					reclampTagPopover(popover, win);
					input.focus({ preventScroll: true });
				}
			});
		}
	};

	newBtn.onclick = e => {
		EventHelper.stop(e, true);
		setCreatorVisible(!creatorOpen);
	};
	clearBtn.onclick = e => {
		EventHelper.stop(e, true);
		tagsService.clearTags(uris);
	};
	doneBtn.onclick = e => {
		EventHelper.stop(e, true);
		close();
	};

	renderGrid();
	win.requestAnimationFrame(() => {
		if (!closed && popover.isConnected) {
			reclampTagPopover(popover, win);
		}
	});
	store.add(tagsService.onDidChangeTags(renderGrid));
	store.add(addDisposableListener(doc, EventType.KEY_DOWN, e => {
		if (!closed && e.key === 'Escape') {
			EventHelper.stop(e, true);
			if (creatorOpen) {
				setCreatorVisible(false);
			} else {
				close();
			}
		}
	}, true));
	store.add(addDisposableListener(doc, EventType.MOUSE_DOWN, e => {
		if (!closed && !isEventInsidePopover(e, popover)) {
			close();
		}
	}, true));
	return store;
}

export function promptCreateProjectTag(
	anchor: ProjectTagPopoverAnchor,
	tagsService: IAdeProjectTagsService,
	assignToUris?: readonly URI[],
): void {
	disposeActiveTagPopover();
	const win = isHTMLElement(anchor) ? getWindow(anchor) : mainWindow;
	const doc = win.document;
	const host = resolvePopoverHost(anchor, doc);
	if (!host) { return; }

	const store = new DisposableStore();
	activeTagPopover = store;

	const popover = $('.ade-tag-create-popover', {
		role: 'dialog',
		'aria-label': adeBi('New project tag', '新建项目标签'),
	});
	mountTopLayerPopover(host, popover, store);
	positionTagPopover(popover, anchor, win, 256, 220);

	append(popover, $('label.ade-tag-create-title', {}, adeBi('New project tag', '新建项目标签')));

	let closed = false;
	const close = () => {
		if (closed) { return; }
		closed = true;
		if (activeTagPopover === store) {
			activeTagPopover = undefined;
		}
		store.dispose();
	};

	const input = renderCustomTagCreatorForm(popover, store, tagsService, {
		assignToUris,
		onCreated: () => close(),
		onCancel: () => close(),
	});

	store.add(addDisposableListener(doc, EventType.KEY_DOWN, e => {
		if (!closed && e.key === 'Escape') {
			EventHelper.stop(e, true);
			close();
		}
	}, true));
	store.add(addDisposableListener(doc, EventType.MOUSE_DOWN, e => {
		if (!closed && !isEventInsidePopover(e, popover)) {
			close();
		}
	}, true));

	win.requestAnimationFrame(() => {
		if (closed || !input.isConnected) { return; }
		reclampTagPopover(popover, win);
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
	_contextMenuService: IContextMenuService,
	tagsService: IAdeProjectTagsService,
	projectUris: readonly URI[],
): void {
	disposeActiveTagPopover();
	const win = getWindow(anchor);
	const doc = win.document;
	const host = resolvePopoverHost(anchor, doc);
	if (!host) { return; }

	const store = new DisposableStore();
	activeTagPopover = store;

	const popover = $('.ade-tag-filter-popover', {
		role: 'dialog',
		'aria-label': adeBi('Filter projects by tag', '按标签筛选项目'),
	});
	mountTopLayerPopover(host, popover, store);
	positionTagPopover(popover, anchor, win, 232, 320);

	let closed = false;
	const close = () => {
		if (closed) { return; }
		closed = true;
		if (activeTagPopover === store) {
			activeTagPopover = undefined;
		}
		store.dispose();
	};

	const list = append(popover, $('.ade-tag-filter-list'));
	const countFor = (tagId: string) => projectUris.filter(uri => tagsService.hasTag(uri, tagId)).length;

	const renderList = () => {
		clearNode(list);
		const activeId = tagsService.activeFilterTagId;

		const allRow = append(list, $(`button.ade-tag-filter-row${!activeId ? '.is-active' : ''}`, {
			type: 'button',
			'data-filter-id': '__all__',
		})) as HTMLButtonElement;
		append(allRow, $('span.ade-tag-filter-all-icon.codicon.codicon-list-flat', { 'aria-hidden': 'true' }));
		append(allRow, $('span.ade-tag-filter-row-label', {}, adeBi('All Projects', '全部项目')));
		append(allRow, $('span.ade-tag-filter-row-count', {}, String(projectUris.length)));
		if (!activeId) {
			append(allRow, $('span.ade-tag-filter-row-check.codicon.codicon-check', { 'aria-hidden': 'true' }));
		}
		allRow.onclick = e => {
			EventHelper.stop(e, true);
			tagsService.setActiveFilterTag(undefined);
			close();
		};

		append(list, $('.ade-tag-filter-sep'));

		for (const tag of tagsService.getAllTags()) {
			const isActive = activeId === tag.id;
			const row = append(list, $(`button.ade-tag-filter-row.ade-tag-color-${tag.color}${isActive ? '.is-active' : ''}`, {
				type: 'button',
				'data-filter-id': tag.id,
			})) as HTMLButtonElement;
			row.appendChild(createProjectTagIconElement(tag.icon, tag.color, 15, doc));
			append(row, $('span.ade-tag-filter-row-label', {}, tag.label));
			append(row, $('span.ade-tag-filter-row-count', {}, String(countFor(tag.id))));
			if (isActive) {
				append(row, $('span.ade-tag-filter-row-check.codicon.codicon-check', { 'aria-hidden': 'true' }));
			}
			if (!tag.builtin) {
				const delBtn = append(row, $('span.ade-tag-picker-delete.codicon.codicon-close', {
					role: 'button',
					title: adeBi(`Delete "${tag.label}"`, `删除“${tag.label}”`),
					'aria-label': adeBi(`Delete "${tag.label}"`, `删除“${tag.label}”`),
				}));
				delBtn.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
				delBtn.onclick = e => {
					EventHelper.stop(e, true);
					tagsService.deleteCustomTag(tag.id);
				};
			}
			row.onclick = e => {
				EventHelper.stop(e, true);
				tagsService.setActiveFilterTag(isActive ? undefined : tag.id);
				close();
			};
		}
	};

	renderList();
	store.add(tagsService.onDidChangeTags(renderList));

	const footer = append(popover, $('.ade-tag-filter-popover-footer'));
	const createBtn = append(footer, $('button.ade-tag-picker-footer-btn', { type: 'button' }, adeBi('+ New Tag…', '+ 新建标签…'))) as HTMLButtonElement;
	createBtn.onclick = e => {
		EventHelper.stop(e, true);
		promptCreateProjectTag(anchor, tagsService);
	};

	store.add(addDisposableListener(doc, EventType.KEY_DOWN, e => {
		if (!closed && e.key === 'Escape') {
			EventHelper.stop(e, true);
			close();
		}
	}, true));
	store.add(addDisposableListener(doc, EventType.MOUSE_DOWN, e => {
		if (!closed && !isEventInsidePopover(e, popover)) {
			close();
		}
	}, true));
	win.requestAnimationFrame(() => {
		if (!closed && popover.isConnected) {
			reclampTagPopover(popover, win);
		}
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

	const iconEl = append(banner, $('span.ade-tag-filter-icon', { 'aria-hidden': 'true' }));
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
		clearNode(iconEl);
		iconEl.appendChild(createProjectTagIconElement(tag.icon, tag.color, 14, banner.ownerDocument));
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
