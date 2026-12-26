/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/adePages.css';
import { $, addDisposableListener, append, EventHelper, EventType, getWindow } from '../../../../base/browser/dom.js';
import { AnchorAlignment } from '../../../../base/browser/ui/contextview/contextview.js';
import { IAction, Separator, SubmenuAction, toAction } from '../../../../base/common/actions.js';
import { RunOnceScheduler, Sequencer } from '../../../../base/common/async.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/resources.js';
import { IMenuService, MenuId } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextMenuService } from '../../../../platform/contextview/browser/contextMenuService.js';
import { MenuActionWithSubmenu } from '../../../../base/browser/ui/menu/menu.js';
import { EditorActivation } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { MainEditorPart } from '../../../browser/parts/editor/editorPart.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { GroupModelChangeKind } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { GroupDirection, IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { adeBi } from '../common/adeLocalization.js';
import { AdePageTab } from './adePageTab.js';
import { borrowSingletonSessionEditor, IAdeEngineSession, IAdeSessionsService, isSingletonSessionEditor, openAgentSessionInEditor, sessionKey } from './adeSessionsService.js';

const key = 'aexus.mainPages.v1';
interface Page { name: string; groups: number[]; active: number }
interface Tab { id: number; editor: EditorInput }

function tabKey(editor: EditorInput) {
	return sessionKey(editor) ?? editor.resource?.toString();
}

function describeTab({ editor }: Tab) {
	return { title: editor.getName(), uri: tabKey(editor) };
}

function findTab(tabs: Tab[], ref: string): Tab | 'ambiguous' | undefined {
	const exact = tabs.find(t => sessionKey(t.editor) === ref) ?? tabs.find(t => t.editor.resource?.toString() === ref);
	if (exact) { return exact; }
	const named = tabs.filter(t => t.editor.getName() === ref);
	return named.length > 1 ? 'ambiguous' : named[0];
}

function parseMove(args: string[]) {
	const refs: string[] = [];
	const from = new Set<string>();
	let to: string | undefined;
	let create = false, background = false, switched = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		switch (arg) {
			case '--to':
			case '--from': {
				const name = args[++i]?.trim();
				if (!name || name.startsWith('--')) { throw new Error(`Expected a page after ${arg}`); }
				if (arg === '--from') { from.add(name); }
				else if (to) { throw new Error('Specify --to only once'); }
				else { to = name; }
				break;
			}
			case '--create': create = true; break;
			case '--switch': switched = true; break;
			case '--background': background = true; break;
			default:
				if (arg.startsWith('--')) { throw new Error(`Unknown page move flag: ${arg}`); }
				refs.push(arg);
		}
	}
	if (switched && background) { throw new Error('Choose either --switch or --background'); }
	const target = to ?? refs.shift()?.trim();
	if (!target) { throw new Error('Expected a target page'); }
	return { target, refs, from, create, switched: switched || args.length === 1 };
}

function transferTab(source: IEditorGroup, editor: EditorInput, target: IEditorGroup, placeholder?: EditorInput): void {
	// Append explicitly: inserting each inactive tab next to the active one reverses a batch.
	if (!source.moveEditor(editor, target, {
		index: placeholder ? target.getIndexOfEditor(placeholder) : target.count,
		pinned: true, sticky: source.isSticky(editor), preserveFocus: true, activation: EditorActivation.PRESERVE,
		inactive: placeholder ? target.activeEditor !== placeholder : target.count > 0,
	})) { throw new Error(`Could not move ${editor.getName()}`); }
}

export class AdePages extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'aexus.mainPages';
	private readonly part: MainEditorPart;
	private readonly menus: ContextMenuService;
	private readonly button = $('button.ade-page-switch', { type: 'button', 'aria-haspopup': 'menu' },
		$('span.codicon.codicon-more'));
	private pages: Page[] = [];
	private current!: Page;
	private creating = false;
	private readonly renderSoon = this._register(new RunOnceScheduler(() => this.render(), 0));
	private readonly loadSoon = this._register(new RunOnceScheduler(() => this.loadTab(), 30));
	private readonly categories = new Sequencer();
	private readonly deduplicate = this._register(new RunOnceScheduler(() => this.removeDuplicates(), 0));
	private readonly opening = new Set<EditorInput>();
	private renamePopover: DisposableStore | undefined;

	constructor(
		@IEditorGroupsService groups: IEditorGroupsService,
		@IEditorService private readonly editors: IEditorService,
		@IStorageService private readonly storage: IStorageService,
		@IInstantiationService private readonly factory: IInstantiationService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@IQuickInputService private readonly quick: IQuickInputService,
		@IMenuService private readonly menuService: IMenuService,
		@INotificationService private readonly notifications: INotificationService,
	) {
		super();
		// Native OS menus do not deliver secondary clicks on their items.
		this.menus = this._register(factory.createInstance(ContextMenuService));
		this.part = groups.mainPart as MainEditorPart;
		if (this.part instanceof MainEditorPart) {
			void this.part.whenReady.then(() => this.init());
		}
	}

	private init(): void {
		const part = this.part;
		const saved = this.storage.getObject<Page[]>(key, StorageScope.WORKSPACE, []);
		for (const page of saved) {
			page.groups = page.groups.filter(id => part.getGroup(id));
			if (page.groups.length) { this.pages.push(page); }
		}
		const active = part.activeGroup.id;
		if (!this.pages.length) { this.pages.push({ name: adeBi('Main', '主页'), groups: [], active }); }
		this.current = this.owner(active) ?? this.pages[0];
		for (const group of part.groups) {
			if (!this.owner(group.id)) { this.current.groups.push(group.id); }
			this.watch(group);
		}
		this.current.active = active;
		this.button.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
		this.button.onclick = e => { e.stopPropagation(); this.menu(this.button); };
		this._register(part.onDidChangeEditorPartOptions(() => this.renderSoon.schedule()));
		this._register(part.onDidAddGroup(group => {
			this.watch(group);
			if (!this.creating) { this.current.groups.push(group.id); this.save(); }
		}));
		this._register(part.onDidChangeActiveGroup(group => {
			const page = this.owner(group.id);
			if (!page) { return; }
			const changed = this.current !== page;
			this.current = page;
			page.active = group.id;
			if (changed) { this.show(); }
			this.save();
			this.loadSoon.schedule();
		}));
		this._register(part.onDidRemoveGroup(group => {
			const page = this.owner(group.id);
			if (!page) { return; }
			page.groups = page.groups.filter(id => id !== group.id);
			if (!page.groups.length) { this.pages.splice(this.pages.indexOf(page), 1); }
			else if (!page.groups.includes(page.active)) { page.active = page.groups[0]; }
			if (this.pages.length) {
				this.current = this.owner(part.activeGroup.id) ?? this.pages[0];
				this.show();
				this.save();
			}
		}));
		this._register(part.onDidChangeGroupMaximized(maximized => {
			if (!maximized && this.pages.length > 1) { this.show(); }
		}));
		this._register(CommandsRegistry.registerCommand('aexus.pages', (_accessor, verb: string, name?: string, value?: string, rows?: IAdeEngineSession[], cliArgs?: string[]) => this.run(verb, name, value, rows, cliArgs)));
		this.updateGroups();
		if (this.pages.length > 1) { this.show(); }
		this.render();
		void part.whenRestored.then(() => {
			this.deduplicate.schedule();
			this.loadSoon.schedule();
		});
	}

	private watch(group: IEditorGroup): void {
		const store = new DisposableStore();
		store.add(group.onDidModelChange(e => {
			if (e.kind === GroupModelChangeKind.EDITOR_OPEN) { this.deduplicate.schedule(); }
			if (e.kind === GroupModelChangeKind.EDITOR_OPEN || e.kind === GroupModelChangeKind.EDITOR_CLOSE) { this.renderSoon.schedule(); }
		}));
		store.add(group.onDidActiveEditorChange(() => this.loadSoon.schedule()));
		store.add(group.onWillDispose(() => store.dispose()));
	}

	private updateGroups(): void {
		for (const page of this.pages) {
			for (const id of page.groups) {
				const group = this.part.getGroup(id);
				if (group) { group.keepEmpty = page.groups.length === 1; }
			}
		}
	}

	private save(): void {
		this.updateGroups();
		this.storage.store(key, this.pages, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.renderSoon.schedule();
	}

	private show(): void { this.part.showGroupSet(new Set(this.current.groups)); }
	private owner(id: number) { return this.pages.find(p => p.groups.includes(id)); }
	private group(page: Page) { return this.part.getGroup(page.active) ?? this.part.getGroup(page.groups[0])!; }
	private tabs(page: Page) {
		return page.groups.flatMap(id => this.part.getGroup(id)?.editors.map(editor => ({ id, editor })) ?? []);
	}

	private select(page: Page): void {
		const group = this.group(page);
		this.part.activateGroup(group, true);
		group.focus();
	}

	private create(title = adeBi('Page', '页面'), background = false): Page {
		let name = title.trim() || adeBi('Page', '页面');
		for (let n = 2; this.pages.some(p => p.name === name); n++) { name = title.trim() + ' ' + n; }
		this.creating = true;
		let group: IEditorGroup;
		try { group = this.part.addGroup(this.part.activeGroup, GroupDirection.RIGHT); }
		finally { this.creating = false; }
		const page = { name, groups: [group.id], active: group.id };
		this.pages.push(page);
		if (background) { this.show(); this.save(); } else { this.select(page); }
		return page;
	}

	private rename(page: Page, value: string): void {
		const name = value.trim();
		if (!name || this.pages.some(p => p !== page && p.name === name)) { throw new Error(adeBi('Choose a unique page name.', '请使用不重复的页面名称。')); }
		page.name = name;
		this.save();
	}

	private async close(page: Page): Promise<void> {
		if (this.pages.length === 1 || !this.pages.includes(page)) { return; }
		for (const id of [...page.groups]) {
			const group = this.part.getGroup(id);
			if (!group || !await group.closeAllEditors()) { return; }
			if (this.part.getGroup(id)?.isEmpty) { this.part.removeGroup(id); }
		}
	}

	private reorder(source: Page, target: Page): void {
		const index = this.pages.indexOf(target);
		this.pages.splice(this.pages.indexOf(source), 1);
		this.pages.splice(index, 0, source);
		this.save();
	}

	private async moveTabs({ target, refs, from, create, switched }: ReturnType<typeof parseMove>, explicitTabs?: Tab[]) {
		const sources = [...from].map(name => {
			const page = this.pages.find(p => p.name === name);
			if (!page) { throw new Error(`Unknown source page: ${name}`); }
			return page;
		});
		const existing = this.pages.find(p => p.name === target);
		if (!existing && !create) { throw new Error('Choose a page from page list (or pass --create)'); }
		const page = existing ?? this.create(target, true);
		const active = this.part.activeGroup;
		const requests: (Tab | string)[] = explicitTabs?.length ? explicitTabs
			: refs.length ? refs
				: sources.length ? sources.flatMap(p => this.listedTabs(p))
					: active.activeEditor ? [{ id: active.id, editor: active.activeEditor }] : [];
		if (!sources.length && refs.length) {
			sources.push(this.current, ...this.pages.filter(p => p !== this.current && p !== page));
		}

		const moved: (ReturnType<typeof describeTab> & { fromPage: string; deduplicated?: boolean })[] = [];
		const skipped: { ref: string; reason: 'not-found' | 'ambiguous' | 'already-on-target' }[] = [];
		let first: Tab | undefined;
		for (const request of requests) {
			const tab = typeof request === 'string'
				? findTab(sources.flatMap(p => this.listedTabs(p)), request) ?? findTab(this.listedTabs(page), request)
				: request;
			if (!tab || tab === 'ambiguous') {
				skipped.push({ ref: String(request), reason: tab ?? 'not-found' });
				continue;
			}
			const sourcePage = this.owner(tab.id)!;
			const info = describeTab(tab);
			if (sourcePage === page) {
				skipped.push({ ref: typeof request === 'string' ? request : info.uri ?? info.title, reason: 'already-on-target' });
				first ??= tab;
				continue;
			}

			const source = this.part.getGroup(tab.id)!;
			const duplicate = info.uri ? this.listedTabs(page).find(t => tabKey(t.editor) === info.uri) : undefined;
			const destination = duplicate ? this.part.getGroup(duplicate.id)! : this.group(page);
			if (duplicate && (tab.editor instanceof AdePageTab || !(duplicate.editor instanceof AdePageTab))) {
				const closed = tab.editor instanceof ChatEditorInput
					? await tab.editor.closeForMove(source)
					: await source.closeEditor(tab.editor, { preserveFocus: true });
				if (!closed) { throw new Error(`Could not close duplicate ${info.title}`); }
				first ??= duplicate;
			} else {
				transferTab(source, tab.editor, destination, duplicate?.editor);
				if (duplicate) { await destination.closeEditor(duplicate.editor, { preserveFocus: true }); }
				if (!first || first.editor === duplicate?.editor) { first = { id: destination.id, editor: tab.editor }; }
			}
			moved.push({ ...info, fromPage: sourcePage.name, ...(duplicate && { deduplicated: true }) });
		}
		if (switched) {
			if (first) { page.active = first.id; }
			this.select(page);
			if (first) { await this.part.getGroup(first.id)!.openEditor(first.editor, { pinned: true }); }
		}
		return { toPage: page.name, created: !existing, switched, fromPages: [...new Set(moved.map(m => m.fromPage))], moved, skipped, pages: this.listPages() };
	}

	private async collectProject(project?: string): Promise<void> {
		const open = this.tabs(this.current);
		const catalog = new Map((await this.sessions.catalog()).map(row => [row.resource.toString(), row]));
		const choices = new Map<string, { label: string; description: string; tabs: typeof open }>();
		for (const tab of open) {
			const row = tab.editor instanceof AdePageTab ? tab.editor.session : catalog.get(sessionKey(tab.editor) ?? '');
			if (!row) { continue; }
			const uri = row.projectUri.toString();
			const choice = choices.get(uri) ?? { label: basename(row.projectUri), description: uri, tabs: [] };
			choice.tabs.push(tab);
			choices.set(uri, choice);
		}
		if (!choices.size) { throw new Error(adeBi('No project sessions on this page.', '当前页面没有项目会话。')); }
		const choice = project ? choices.get(project) : await this.quick.pick([...choices.values()], { placeHolder: adeBi('Move open sessions for a project to a new page', '选择项目，将已打开的会话移到新页面') });
		if (!choice) { if (project) { throw new Error('Use an open project URI'); } return; }
		const page = this.create(choice.label, true);
		const target = this.group(page);
		for (const { id, editor } of choice.tabs) {
			const source = this.part.getGroup(id);
			if (source) { transferTab(source, editor, target); }
		}
		this.select(page);
	}

	private openSessionsOnPage(page: Page) {
		const open = new Map<string, Tab>();
		for (const tab of this.tabs(page)) {
			const key = sessionKey(tab.editor);
			if (!key) { continue; }
			const existing = open.get(key);
			if (!existing) {
				open.set(key, tab);
				continue;
			}
			if (existing.editor instanceof AdePageTab && !(tab.editor instanceof AdePageTab)) {
				open.set(key, tab);
			} else if (!(existing.editor instanceof AdePageTab) && !(tab.editor instanceof AdePageTab)) {
				const existingActive = this.part.getGroup(existing.id)?.activeEditor === existing.editor;
				const tabActive = this.part.getGroup(tab.id)?.activeEditor === tab.editor;
				if (!existingActive && tabActive) {
					open.set(key, tab);
				}
			}
		}
		return open;
	}

	private findSingletonOnOtherPages(currentPage: Page, uri: string): Tab | undefined {
		for (const page of this.pages) {
			if (page === currentPage) { continue; }
			for (const tab of this.tabs(page)) {
				if (sessionKey(tab.editor) === uri && isSingletonSessionEditor(tab.editor)) {
					return tab;
				}
			}
		}
		return undefined;
	}

	// During lazy loading the real editor can appear before its placeholder closes.
	private listedTabs(page: Page) {
		const tabs = this.tabs(page);
		if (!this.opening.size) { return tabs; }
		const resolved = new Set(tabs.filter(({ editor }) => !(editor instanceof AdePageTab)).map(({ editor }) => sessionKey(editor)));
		return tabs.filter(({ editor }) => !(editor instanceof AdePageTab) || !resolved.has(sessionKey(editor)));
	}

	// Allow the same session to stay open across multiple pages; only deduplicate
	// redundant placeholders or duplicate singleton tabs within the same page.
	private async removeDuplicates(): Promise<void> {
		for (const page of this.pages) {
			const open = this.openSessionsOnPage(page);
			for (const { id, editor } of this.tabs(page)) {
				const key = sessionKey(editor);
				const keep = key && open.get(key);
				if (!keep || this.opening.has(editor) || editor.isDirty()) { continue; }
				if (keep.id === id && keep.editor === editor) { continue; }
				if (!(editor instanceof AdePageTab) && !isSingletonSessionEditor(editor)) { continue; }
				await this.part.getGroup(id)?.closeEditor(editor, { preserveFocus: true });
			}
		}
	}

	private async openCategory(name: string, rows: IAdeEngineSession[], background: boolean): Promise<void> {
		if (!rows.length) { throw new Error(adeBi('No available sessions in this category.', '该分类没有可打开的会话。')); }
		const existing = this.pages.find(p => p.name === name);
		const page = existing ?? this.create(name, background);
		const onPage = this.openSessionsOnPage(page);
		const missing = rows.filter(row => !onPage.has(row.resource.toString()));
		if (!background && existing) { this.select(page); }
		if (!missing.length) { return; }
		const target = this.group(page);
		await target.openEditors(missing.map(session => ({
			editor: this.factory.createInstance(AdePageTab, session),
			options: { pinned: true, preserveFocus: background, activation: background ? EditorActivation.PRESERVE : undefined },
		})));
	}

	private async loadTab(): Promise<void> {
		const group = this.part.activeGroup;
		const tab = group.activeEditor;
		if (!(tab instanceof AdePageTab) || this.opening.has(tab)) { return; }
		const index = group.getIndexOfEditor(tab);
		const sticky = group.isSticky(tab);
		this.opening.add(tab);
		try {
			const uri = sessionKey(tab);
			const page = this.owner(group.id) ?? this.current;
			// 1. If already resolved on this same page, reveal it and close this placeholder.
			const onSamePage = uri && this.openSessionsOnPage(page).get(uri);
			if (onSamePage && onSamePage.editor !== tab) {
				await this.part.getGroup(onSamePage.id)?.openEditor(onSamePage.editor, { pinned: true });
				await group.closeEditor(tab, { preserveFocus: true });
				return;
			}
			// 2. If a single-instance panel (Claude/Codex/Pi/OpenCode/Kilo) is live on another page,
			//    borrow it seamlessly while leaving a lightweight placeholder on that hidden page.
			const otherSingleton = uri && this.findSingletonOnOtherPages(page, uri);
			if (otherSingleton) {
				const sourceGroup = this.part.getGroup(otherSingleton.id);
				if (sourceGroup && await borrowSingletonSessionEditor(this.factory, sourceGroup, otherSingleton.editor, group, tab.session, index)) {
					await group.closeEditor(tab, { preserveFocus: true });
					return;
				}
			}
			// 3. Otherwise open (or attach to the shared live surface for Antigravity/Remote/Chat/Cline/DSH).
			await openAgentSessionInEditor(this.factory, this.editors, tab.session, this.sessions, () => this.part.activeGroup === group && group.activeEditor === tab);
			const visibleGroups = new Set<IEditorGroup>();
			for (const id of page.groups) {
				const pageGroup = this.part.getGroup(id);
				if (pageGroup) { visibleGroups.add(pageGroup); }
			}
			for (const candidateGroup of this.part.groups) {
				if (!candidateGroup.pageHidden) { visibleGroups.add(candidateGroup); }
			}
			let actualGroup: IEditorGroup | undefined;
			let actual: EditorInput | undefined;
			for (const candidateGroup of visibleGroups) {
				const found = candidateGroup.editors.find(e => !(e instanceof AdePageTab) && sessionKey(e) === uri);
				if (found) {
					actualGroup = candidateGroup;
					actual = found;
					break;
				}
			}
			if (actual && actualGroup) {
				if (actualGroup === group) {
					group.moveEditor(actual, group, { index, pinned: true, sticky });
					if (sticky) { group.stickEditor(actual); }
					if (group.getIndexOfEditor(tab) >= 0) {
						await group.closeEditor(tab);
					}
				} else {
					await actualGroup.openEditor(actual, { pinned: true, sticky });
					if (sticky) { actualGroup.stickEditor(actual); }
					if (group.getIndexOfEditor(tab) >= 0) {
						await group.closeEditor(tab, { preserveFocus: true });
					}
				}
			}
		} catch (error) {
			this.notifications.error(error instanceof Error ? error : String(error));
		} finally {
			this.opening.delete(tab);
			this.deduplicate.schedule();
		}
	}

	private async run(verb: string, name?: string, value?: string, rows?: IAdeEngineSession[], cliArgs?: string[]) {
		const page = this.pages.find(p => p.name === name);
		const args = cliArgs ?? [name, value].filter(arg => arg !== undefined);
		switch (verb) {
			case 'list': break;
			case 'new': {
				const names = args.filter(arg => arg !== '--background');
				if (names.length > 1 || names[0]?.startsWith('--')) { throw new Error('Expected page new [--background] [NAME]'); }
				this.create(names[0], args.includes('--background'));
				break;
			}
			case 'move': return this.moveTabs(parseMove(args));
			case 'project': await this.collectProject(name); break;
			case 'category': await this.categories.queue(() => this.openCategory(name!, rows!, value === '--background')); break;
			case 'retry': return this.loadTab();
			default:
				if (!page) { throw new Error('Choose a page from page list'); }
				switch (verb) {
					case 'switch': this.select(page); break;
					case 'rename': this.rename(page, value ?? ''); break;
					case 'close':
						if (value !== '--yes') { throw new Error('Page close requires --yes'); }
						await this.close(page);
						break;
					case 'reorder': {
						const target = this.pages.find(p => p.name === value);
						if (!target) { throw new Error('Choose a target page'); }
						this.reorder(page, target);
						break;
					}
					default: throw new Error('Unknown page command');
				}
		}
		return this.listPages();
	}

	private listPages() {
		return this.pages.map(p => ({
			name: p.name, active: p === this.current,
			tabs: this.listedTabs(p).map(describeTab),
		}));
	}

	override dispose(): void {
		this.closeRenamePopover();
		super.dispose();
	}

	private closeRenamePopover(): void {
		if (this.renamePopover) {
			this.renamePopover.dispose();
			this.renamePopover = undefined;
		}
	}

	private promptName(page: Page): void {
		this.closeRenamePopover();
		const win = getWindow(this.button);
		const doc = win.document;
		if (!doc.body) { return; }

		const store = new DisposableStore();
		this.renamePopover = store;

		const popover = append(doc.body, $('.ade-page-rename-popover', { role: 'dialog', 'aria-label': adeBi('Rename page', '重命名页面') }));
		const rect = this.button.getBoundingClientRect();
		const top = Math.max(8, Math.round((rect.height ? rect.bottom : 36) + 4));
		const right = Math.max(8, Math.round(win.innerWidth - (rect.width ? rect.right : win.innerWidth - 12)));
		popover.style.top = `${top}px`;
		popover.style.right = `${right}px`;

		append(popover, $('label.ade-page-rename-label', {}, adeBi('Rename page', '重命名页面')));
		const input = append(popover, $('input.ade-page-rename-input', {
			type: 'text',
			value: page.name,
			'aria-label': adeBi('Page name', '页面名称'),
		})) as HTMLInputElement;
		const errorEl = append(popover, $('.ade-page-rename-error'));
		errorEl.hidden = true;

		let closed = false;
		let readyForBlur = false;
		const close = (restoreFocus: boolean) => {
			if (closed) { return; }
			closed = true;
			this.closeRenamePopover();
			if (restoreFocus) {
				this.part.activeGroup.focus();
			}
		};
		const validate = (raw: string): string | undefined => {
			const trimmed = raw.trim();
			if (!trimmed) {
				return adeBi('Page name cannot be empty.', '页面名称不能为空。');
			}
			if (this.pages.some(p => p !== page && p.name === trimmed)) {
				return adeBi('Choose a unique page name.', '请使用不重复的页面名称。');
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
			const trimmed = input.value.trim();
			if (trimmed !== page.name && this.pages.includes(page)) {
				this.rename(page, trimmed);
			}
			close(true);
		};

		store.add(addDisposableListener(input, EventType.INPUT, () => { updateValidation(); }));
		store.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
			e.stopPropagation();
			if (e.isComposing || e.keyCode === 229) { return; }
			if (e.key === 'Enter') {
				EventHelper.stop(e, true);
				commit();
			} else if (e.key === 'Escape') {
				EventHelper.stop(e, true);
				close(true);
			}
		}));
		store.add(addDisposableListener(input, EventType.BLUR, () => {
			if (!readyForBlur || closed) { return; }
			win.setTimeout(() => {
				if (!closed && doc.activeElement !== input && !popover.contains(doc.activeElement)) {
					close(false);
				}
			}, 0);
		}));
		store.add(addDisposableListener(doc, EventType.MOUSE_DOWN, e => {
			const target = e.target;
			const isDomNode = Boolean(target && typeof (target as Node).nodeType === 'number');
			if (!closed && (!isDomNode || !popover.contains(target as Node))) {
				close(false);
			}
		}, true));
		store.add({
			dispose: () => {
				popover.remove();
			},
		});

		win.requestAnimationFrame(() => {
			if (closed || !input.isConnected) { return; }
			input.focus({ preventScroll: true });
			input.select();
			readyForBlur = true;
		});
	}

	private moveTargetActions(
		idPrefix: string,
		others: readonly Page[],
		onSelectPage: (target: Page) => Promise<unknown> | void,
		onNewPage: () => Promise<unknown> | void,
	): IAction[] {
		return Separator.join(
			others.map(p => toAction({
				id: `${idPrefix}.${p.active}`,
				label: `${p.name}  ·  ${this.listedTabs(p).length}`,
				run: () => onSelectPage(p),
			})),
			[toAction({
				id: `${idPrefix}.new`,
				label: adeBi('New page', '新建主页面'),
				run: () => onNewPage(),
			})],
		);
	}

	private async moveActiveTabToNewPage(): Promise<void> {
		const target = this.create(undefined, true);
		await this.moveTabs({ target: target.name, refs: [], from: new Set(), create: false, switched: true });
	}

	private async moveAllTabsToNewPage(sourcePage: Page): Promise<void> {
		const target = this.create(undefined, true);
		await this.moveTabs({ target: target.name, refs: [], from: new Set([sourcePage.name]), create: false, switched: true });
	}

	private async pickTabsAndMove(sourcePage: Page, targetPage: Page | undefined): Promise<void> {
		const currentTabs = this.listedTabs(sourcePage);
		if (!currentTabs.length) { return; }
		const activeEditor = this.part.activeGroup.activeEditor;
		const items = currentTabs.map(tab => {
			let description: string | undefined;
			if (tab.editor instanceof AdePageTab) {
				description = this.sessions.getEngineName(tab.editor.session.engineId);
			} else {
				const key = sessionKey(tab.editor);
				if (key) {
					const scheme = key.split(':')[0];
					description = this.sessions.getEngineName(scheme);
				} else {
					const desc = tab.editor.getDescription();
					if (desc && !desc.startsWith('file://')) {
						description = desc;
					}
				}
			}
			return {
				label: tab.editor.getName(),
				description,
				picked: tab.editor === activeEditor,
				tab,
			};
		});
		const picked = await this.quick.pick(items, {
			anchor: this.button,
			anchorPosition: 'below',
			canPickMany: true,
			matchOnDescription: true,
			placeHolder: targetPage
				? adeBi(`Move tabs from "${sourcePage.name}" to "${targetPage.name}"`, `选择“${sourcePage.name}”中的标签移到“${targetPage.name}”`)
				: adeBi(`Move tabs from "${sourcePage.name}" to a new page`, `选择“${sourcePage.name}”中的标签移到新页面`),
		});
		if (!picked?.length) { return; }
		const destination = targetPage ?? this.create(undefined, true);
		await this.moveTabs(
			{ target: destination.name, refs: [], from: new Set(), create: false, switched: true },
			picked.map(item => item.tab),
		);
	}

	private menu(anchor: HTMLElement): void {
		this.closeRenamePopover();
		const page = this.current;
		const others = this.pages.filter(p => p !== page);
		const currentTabs = this.listedTabs(page);
		const index = this.pages.indexOf(page);
		const group = this.part.activeGroup;
		const store = new DisposableStore();
		const context = { groupId: group.id };
		const editor = group.createEditorActions(store, MenuId.EditorTitle, { useEditorTitleMenu: true }).actions;
		const layout = group.createEditorActions(store, MenuId.EditorTitleLayout).actions;
		const empty = group.isEmpty ? this.menuService.getMenuActions(MenuId.EmptyEditorGroupContext, group.scopedContextKeyService, { arg: context }).map(([, actions]) => actions) : [];
		this.menus.showContextMenu({
			getAnchor: () => anchor,
			getMenuClassName: () => 'ade-pages-menu',
			anchorAlignment: AnchorAlignment.RIGHT,
			getActionsContext: () => context,
			onHide: () => store.dispose(),
			getActions: () => Separator.join([
				...this.pages.map(p => new MenuActionWithSubmenu(toAction({
					id: 'page.switch.' + p.active, label: p.name + '  ·  ' + this.listedTabs(p).length,
					checked: page === p, run: () => this.select(p),
				}), [
					toAction({ id: 'page.rename', label: adeBi('Rename page…', '重命名页面…'), run: () => this.promptName(p) }),
					toAction({ id: 'page.delete', label: adeBi('Delete page only · Keep sessions', '仅删除页面，保留会话'), enabled: this.pages.length > 1, run: () => this.close(p) }),
				])),
				new Separator(),
				toAction({ id: 'page.new', label: adeBi('New page', '新建主页面'), run: () => { this.create(); } }),
				...(group.activeEditor ? [new SubmenuAction(
					'page.moveActive',
					adeBi('Move active tab to', '将当前标签移到'),
					this.moveTargetActions(
						'page.moveActive',
						others,
						p => this.moveTabs({ target: p.name, refs: [], from: new Set(), create: false, switched: true }),
						() => this.moveActiveTabToNewPage(),
					),
				)] : []),
				...(currentTabs.length > 1 ? [
					new SubmenuAction(
						'page.moveAll',
						adeBi('Move all tabs to', '将当前页所有标签移到'),
						this.moveTargetActions(
							'page.moveAll',
							others,
							p => this.moveTabs({ target: p.name, refs: [], from: new Set([page.name]), create: false, switched: true }),
							() => this.moveAllTabsToNewPage(page),
						),
					),
					new SubmenuAction(
						'page.moveSelected',
						adeBi('Move selected tabs to', '选择当前页标签移到'),
						this.moveTargetActions('page.moveSelected', others, p => this.pickTabsAndMove(page, p), () => this.pickTabsAndMove(page, undefined)),
					),
				] : []),
				new Separator(),
				toAction({
					id: 'page.hibernate',
					label: adeBi('Hibernate inactive tabs', '休眠后台标签'),
					run: () => this.factory.invokeFunction(accessor => accessor.get(ICommandService).executeCommand('workbench.action.ade.hibernateInactiveTabs')),
				}),
				toAction({ id: 'page.rename', label: adeBi('Rename page…', '重命名页面…'), run: () => this.promptName(page) }),
				...(others.length ? [
					toAction({ id: 'page.left', label: adeBi('Move page left', '页面前移'), enabled: index > 0, run: () => this.reorder(page, this.pages[index - 1]) }),
					toAction({ id: 'page.right', label: adeBi('Move page right', '页面后移'), enabled: index < this.pages.length - 1, run: () => this.reorder(page, this.pages[index + 1]) }),
					toAction({ id: 'page.close', label: adeBi('Close page', '关闭页面'), run: () => this.close(page) }),
				] : []),
			], editor.primary, layout.primary, editor.secondary, layout.secondary, ...empty),
		});
	}

	private render(): void {
		const group = this.part.activeGroup;
		const children = Array.from(group.element.children);
		const findByClass = (root: Element | undefined, cls: string): Element | undefined => {
			if (!root) { return undefined; }
			for (let i = 0; i < root.children.length; i++) {
				const child = root.children[i];
				if (child.classList.contains(cls)) { return child; }
				const nested = findByClass(child, cls);
				if (nested) { return nested; }
			}
			return undefined;
		};
		const toolbar = group.isEmpty
			? children.find(el => el.classList.contains('editor-group-container-toolbar'))
			: findByClass(children.find(el => el.classList.contains('title')), 'editor-toolbars');
		if (!toolbar) { return; }
		if (this.button.parentElement !== toolbar) { toolbar.prepend(this.button); }
		const label = adeBi('Pages and editor actions', '主页面和编辑器操作') + ' · ' + this.current.name;
		this.button.title = label;
		this.button.setAttribute('aria-label', label);
	}
}
