/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/sessionSearchView.css';
import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IAdeProjectsService } from '../../ade/common/ade.js';
import {
	IAdeEngineSession,
	IAdeSessionSearchMatch,
	IAdeSessionsService,
	openAgentSessionInEditor,
} from '../../ade/browser/adeSessionsService.js';
import { adeBi } from '../../ade/common/adeLocalization.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';

export const SESSION_SEARCH_CONTAINER_ID = 'workbench.view.aexusSessionSearch';
export const SESSION_SEARCH_VIEW_ID = 'aexus.sessionSearch.view';

function formatRelativeTime(timestamp: number | undefined): string {
	if (!timestamp || !Number.isFinite(timestamp)) {
		return '';
	}
	const diff = Math.max(0, Date.now() - timestamp);
	const mins = Math.floor(diff / 60_000);
	if (mins < 1) { return 'now'; }
	if (mins < 60) { return `${mins}m`; }
	const hours = Math.floor(mins / 60);
	if (hours < 24) { return `${hours}h`; }
	const days = Math.floor(hours / 24);
	return `${days}d`;
}

function appendHighlightedText(parent: HTMLElement, text: string, terms: readonly string[]): void {
	if (!terms.length || !text) {
		parent.textContent = text;
		return;
	}
	const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
	if (!escaped.length) {
		parent.textContent = text;
		return;
	}
	const re = new RegExp(`(${escaped.join('|')})`, 'gi');
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		if (m.index > last) {
			parent.appendChild(parent.ownerDocument.createTextNode(text.slice(last, m.index)));
		}
		const mark = append(parent, $('mark.aexus-ss-hit'));
		mark.textContent = m[0];
		last = m.index + m[0].length;
		if (m[0].length === 0) {
			re.lastIndex++;
		}
	}
	if (last < text.length) {
		parent.appendChild(parent.ownerDocument.createTextNode(text.slice(last)));
	}
}

export class SessionSearchViewPane extends ViewPane {

	private inputEl: HTMLInputElement | undefined;
	private clearBtn: HTMLButtonElement | undefined;
	private allScopeBtn: HTMLButtonElement | undefined;
	private projectScopeBtn: HTMLButtonElement | undefined;
	private metaCountEl: HTMLElement | undefined;
	private listEl: HTMLElement | undefined;

	private scope: 'all' | 'project' = 'all';
	private query = '';
	private results: readonly IAdeSessionSearchMatch[] = [];
	private selectedIndex = 0;
	private searchGeneration = 0;
	private isSearching = false;
	private cachedCatalog: readonly IAdeEngineSession[] = [];
	private readonly listDisposables = this._register(new DisposableStore());
	private readonly searchScheduler: RunOnceScheduler;

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IAdeSessionsService private readonly adeSessions: IAdeSessionsService,
		@IEditorService private readonly editorService: IEditorService,
		@IProjectNavigationService private readonly projectNavigation: IProjectNavigationService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.searchScheduler = this._register(new RunOnceScheduler(() => {
			void this.runDeepSearch();
		}, 160));
		this._register(this.adeSessions.onDidChangeSessions(() => {
			if (this.isBodyVisible()) {
				void this.refreshCatalogAndSearch();
			}
		}));
		this._register(this.adeSessions.onDidChangeEngines(() => {
			if (this.isBodyVisible()) {
				void this.refreshCatalogAndSearch();
			}
		}));
		this._register(this.projectNavigation.onDidChangeSelectedProject(() => {
			this.updateScopeButtons();
			if (this.scope === 'project' && this.isBodyVisible()) {
				this.runInstantFilter();
				this.searchScheduler.schedule();
			}
		}));
		this._register(this.onDidChangeBodyVisibility(visible => {
			if (visible) {
				this.updateScopeButtons();
				void this.refreshCatalogAndSearch();
				this.inputEl?.focus();
			}
		}));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const shell = append(container, $('.aexus-ss-shell'));
		const header = append(shell, $('.aexus-ss-header'));

		const inputWrap = append(header, $('.aexus-ss-input-wrap'));
		append(inputWrap, $('span.aexus-ss-input-icon.codicon.codicon-search', { 'aria-hidden': 'true' }));
		this.inputEl = append(inputWrap, $('input.aexus-ss-input', {
			type: 'text',
			placeholder: adeBi('Search sessions (titles & messages)…', '搜索会话标题或聊天内容…'),
			'aria-label': localize('searchSessionsAria', "Search Sessions"),
			spellcheck: 'false',
		})) as HTMLInputElement;
		this.clearBtn = append(inputWrap, $('button.aexus-ss-clear', {
			type: 'button',
			title: localize('clearSessionSearch', "Clear"),
			'aria-label': localize('clearSessionSearch', "Clear"),
			hidden: true,
		})) as HTMLButtonElement;
		append(this.clearBtn, $('span.codicon.codicon-close', { 'aria-hidden': 'true' }));

		const controls = append(header, $('.aexus-ss-controls'));
		const scopes = append(controls, $('.aexus-ss-scopes'));
		this.allScopeBtn = append(scopes, $('button.aexus-ss-scope-btn.active', { type: 'button' })) as HTMLButtonElement;
		this.allScopeBtn.textContent = adeBi('All', '全部项目');
		this.projectScopeBtn = append(scopes, $('button.aexus-ss-scope-btn', { type: 'button' })) as HTMLButtonElement;
		this.metaCountEl = append(controls, $('span.aexus-ss-meta-count'));

		this.listEl = append(shell, $('.aexus-ss-list', { role: 'listbox', 'aria-label': localize('sessionSearchResults', "Session search results") }));

		this._register(addDisposableListener(this.inputEl, EventType.INPUT, () => {
			this.query = this.inputEl?.value ?? '';
			if (this.clearBtn) {
				this.clearBtn.hidden = !this.query;
			}
			this.selectedIndex = 0;
			this.runInstantFilter();
			this.searchScheduler.schedule();
		}));

		this._register(addDisposableListener(this.inputEl, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				if (this.query) {
					e.preventDefault();
					this.clearQuery();
				}
			} else if (e.key === 'ArrowDown') {
				e.preventDefault();
				if (this.results.length > 0) {
					this.selectedIndex = Math.min(this.results.length - 1, this.selectedIndex + 1);
					this.renderResults();
				}
			} else if (e.key === 'ArrowUp') {
				e.preventDefault();
				if (this.results.length > 0) {
					this.selectedIndex = Math.max(0, this.selectedIndex - 1);
					this.renderResults();
				}
			} else if (e.key === 'Enter') {
				e.preventDefault();
				const item = this.results[this.selectedIndex];
				if (item) {
					void this.openMatch(item.session);
				} else {
					void this.runDeepSearch();
				}
			}
		}));

		this._register(addDisposableListener(this.clearBtn, EventType.CLICK, () => {
			this.clearQuery();
			this.inputEl?.focus();
		}));

		this._register(addDisposableListener(this.allScopeBtn, EventType.CLICK, () => {
			if (this.scope !== 'all') {
				this.scope = 'all';
				this.updateScopeButtons();
				this.selectedIndex = 0;
				this.runInstantFilter();
				this.searchScheduler.schedule(0);
			}
		}));

		this._register(addDisposableListener(this.projectScopeBtn, EventType.CLICK, () => {
			if (this.scope !== 'project' && this.getActiveProjectUri()) {
				this.scope = 'project';
				this.updateScopeButtons();
				this.selectedIndex = 0;
				this.runInstantFilter();
				this.searchScheduler.schedule(0);
			}
		}));

		this.updateScopeButtons();
		void this.refreshCatalogAndSearch();
	}

	override focus(): void {
		super.focus();
		this.inputEl?.focus();
		this.inputEl?.select();
	}

	private clearQuery(): void {
		this.query = '';
		if (this.inputEl) {
			this.inputEl.value = '';
		}
		if (this.clearBtn) {
			this.clearBtn.hidden = true;
		}
		this.selectedIndex = 0;
		this.runInstantFilter();
		this.searchScheduler.schedule(0);
	}

	private getActiveProjectUri(): URI | undefined {
		return this.projectNavigation.selectedProject?.uri ?? this.adeProjects.selectedProject?.uri;
	}

	private updateScopeButtons(): void {
		const activeProject = this.getActiveProjectUri();
		if (this.allScopeBtn) {
			this.allScopeBtn.classList.toggle('active', this.scope === 'all');
		}
		if (this.projectScopeBtn) {
			if (!activeProject) {
				this.projectScopeBtn.hidden = true;
				if (this.scope === 'project') {
					this.scope = 'all';
					this.allScopeBtn?.classList.add('active');
				}
			} else {
				this.projectScopeBtn.hidden = false;
				this.projectScopeBtn.textContent = basename(activeProject) || activeProject.authority || adeBi('Current', '当前项目');
				this.projectScopeBtn.classList.toggle('active', this.scope === 'project');
			}
		}
	}

	private async refreshCatalogAndSearch(): Promise<void> {
		try {
			const [catalog, localScan] = await Promise.all([
				this.adeSessions.catalog().catch(() => [] as IAdeEngineSession[]),
				this.adeSessions.fastLocalScan?.({ maxPerEngine: 80, timeoutMs: 3000 }).catch(() => undefined),
			]);
			const byKey = new Map<string, IAdeEngineSession>();
			for (const list of [catalog, localScan ?? []]) {
				for (const item of list) {
					if (!item?.resource || item.secretary) { continue; }
					const key = item.resource.toString();
					const prev = byKey.get(key);
					if (!prev || (item.updated ?? 0) >= (prev.updated ?? 0)) {
						byKey.set(key, item);
					}
				}
			}
			this.cachedCatalog = [...byKey.values()].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
		} catch {
			// Keep existing catalog cache
		}
		this.runInstantFilter();
		await this.runDeepSearch();
	}

	private runInstantFilter(): void {
		const q = this.query.trim().toLowerCase();
		const activeProject = this.scope === 'project' ? this.getActiveProjectUri()?.toString().replace(/\/+$/, '').toLowerCase() : undefined;
		const terms = q ? q.split(/\s+/).filter(Boolean) : [];
		const matches: IAdeSessionSearchMatch[] = [];
		for (const session of this.cachedCatalog) {
			if (activeProject) {
				const proj = session.projectUri.toString().replace(/\/+$/, '').toLowerCase();
				if (proj !== activeProject) { continue; }
			}
			const title = this.adeSessions.getSessionTitle?.(session.resource) || session.label || '';
			if (!terms.length) {
				matches.push({ session, matchSource: 'recent' });
			} else {
				const projName = basename(session.projectUri) || session.projectUri.authority || '';
				const host = session.projectUri.scheme === AEXUS_SSH_SCHEME ? session.projectUri.authority : 'Mac';
				const titleLow = title.toLowerCase();
				const fullLow = `${titleLow} ${projName.toLowerCase()} ${host.toLowerCase()} ${session.engineId.toLowerCase()}`;
				if (terms.every(t => titleLow.includes(t))) {
					matches.push({ session, matchSource: 'title' });
				} else if (terms.every(t => fullLow.includes(t))) {
					matches.push({ session, matchSource: 'project' });
				}
			}
			if (matches.length >= 60) {
				break;
			}
		}
		this.results = matches;
		this.renderResults();
	}

	private async runDeepSearch(): Promise<void> {
		if (!this.adeSessions.searchSessions) {
			return;
		}
		const gen = ++this.searchGeneration;
		const q = this.query.trim();
		const projectUri = this.scope === 'project' ? this.getActiveProjectUri() : undefined;
		if (q) {
			this.isSearching = true;
			this.updateMetaCount();
		}
		try {
			const resp = await this.adeSessions.searchSessions(q, {
				projectUri,
				maxResults: 60,
				includeContent: Boolean(q),
			});
			if (gen !== this.searchGeneration || this._store.isDisposed) {
				return;
			}
			if (resp) {
				// Merge instant catalog matches with backend full-text matches without duplicates.
				const merged: IAdeSessionSearchMatch[] = [];
				const seen = new Set<string>();
				for (const item of resp.results) {
					const k = item.session.resource.toString();
					if (seen.has(k)) { continue; }
					seen.add(k);
					merged.push(item);
				}
				for (const item of this.results) {
					const k = item.session.resource.toString();
					if (seen.has(k)) { continue; }
					seen.add(k);
					merged.push(item);
				}
				this.results = merged.slice(0, 80);
			}
		} finally {
			if (gen === this.searchGeneration && !this._store.isDisposed) {
				this.isSearching = false;
				this.renderResults();
			}
		}
	}

	private updateMetaCount(): void {
		if (!this.metaCountEl) {
			return;
		}
		if (this.isSearching) {
			this.metaCountEl.textContent = adeBi('Searching…', '搜索中…');
		} else if (!this.query.trim()) {
			this.metaCountEl.textContent = adeBi(`${this.results.length} recent`, `最近 ${this.results.length}`);
		} else {
			this.metaCountEl.textContent = adeBi(`${this.results.length} found`, `${this.results.length} 条会话`);
		}
	}

	private renderResults(): void {
		if (!this.listEl) {
			return;
		}
		this.updateMetaCount();
		this.listDisposables.clear();
		clearNode(this.listEl);

		if (this.results.length === 0) {
			const empty = append(this.listEl, $('.aexus-ss-empty'));
			empty.textContent = this.query.trim()
				? adeBi('No matching sessions found.', '未找到匹配的会话。')
				: adeBi('No sessions yet.', '暂无会话记录。');
			return;
		}

		const terms = this.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
		if (this.selectedIndex >= this.results.length) {
			this.selectedIndex = 0;
		}

		for (let i = 0; i < this.results.length; i++) {
			const item = this.results[i];
			const session = item.session;
			const row = append(this.listEl, $(`button.aexus-ss-row${i === this.selectedIndex ? '.is-selected' : ''}`, {
				type: 'button',
				role: 'option',
				'aria-selected': String(i === this.selectedIndex),
			})) as HTMLButtonElement;

			const glyph = append(row, $('span.aexus-ss-glyph', { 'aria-hidden': 'true' }));
			const icon = this.adeSessions.getIcon(session.engineId);
			if (URI.isUri(icon)) {
				append(glyph, $('img', { src: icon.toString(true), alt: '' }));
			} else if (ThemeIcon.isThemeIcon(icon)) {
				glyph.classList.add(...ThemeIcon.asClassNameArray(icon));
			} else {
				glyph.classList.add('codicon', 'codicon-comment-discussion');
			}

			const body = append(row, $('.aexus-ss-body'));
			const titleEl = append(body, $('.aexus-ss-title'));
			const title = this.adeSessions.getSessionTitle?.(session.resource) || session.label || this.adeSessions.getEngineName(session.engineId);
			appendHighlightedText(titleEl, title, terms);

			const host = session.projectUri.scheme === AEXUS_SSH_SCHEME ? session.projectUri.authority : 'Mac';
			const proj = basename(session.projectUri) || session.projectUri.authority || '';
			const time = formatRelativeTime(session.updated);
			const subEl = append(body, $('.aexus-ss-sub'));
			subEl.textContent = [host, proj, time].filter(Boolean).join(' · ');

			if (item.snippet) {
				const snippetEl = append(body, $('.aexus-ss-snippet'));
				appendHighlightedText(snippetEl, item.snippet, terms);
			}

			this.listDisposables.add(addDisposableListener(row, EventType.CLICK, () => {
				this.selectedIndex = i;
				void this.openMatch(session);
			}));
		}
	}

	private async openMatch(session: IAdeEngineSession): Promise<void> {
		if (session.projectUri) {
			this.projectNavigation.selectProject(session.projectUri);
			this.adeProjects.selectProject(session.projectUri);
		}
		await openAgentSessionInEditor(this.instantiationService, this.editorService, session, this.adeSessions);
	}
}
