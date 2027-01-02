/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/adePages.css';
import { $, addDisposableListener, append, EventHelper, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { AnchorAlignment } from '../../../../base/browser/ui/contextview/contextview.js';
import { IAction, Separator, SubmenuAction, toAction } from '../../../../base/common/actions.js';
import { RunOnceScheduler, Sequencer } from '../../../../base/common/async.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { basename } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IMenuService, MenuId, MenuRegistry } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { ContextMenuService } from '../../../../platform/contextview/browser/contextMenuService.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { MenuActionWithSubmenu } from '../../../../base/browser/ui/menu/menu.js';
import { EditorActivation } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService, ServiceIdentifier } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY } from '../../../browser/actions/workspaceCommands.js';
import { MainEditorPart } from '../../../browser/parts/editor/editorPart.js';
import { registerEditorTabContextMenuHook, registerEditorTabQuickPinPredicate } from '../../../browser/parts/editor/editorTabsControl.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { GroupModelChangeKind, isEditorCommandsContext } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { GroupDirection, IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { adeBi } from '../common/adeLocalization.js';
import { IAdeInterruptedSessionsService } from './adeInterruptedSessions.js';
import { editorCodexHostQuery, isProvisionalDraftEditor, navigateCodexEditorToConversation, normalizeCodexHostQuery, sanitizeCodexConversationId } from './adeNativeEditor.js';
import { AdePageTab } from './adePageTab.js';
import { borrowSingletonSessionEditor, IAdeEngineSession, IAdeSessionsService, isSingletonSessionEditor, openAgentSessionInEditor, sessionKey } from './adeSessionsService.js';

function editorDedupKey(editor: EditorInput): string | undefined {
	const base = sessionKey(editor);
	if (!base) {
		return undefined;
	}
	const query = editorCodexHostQuery(editor);
	return query ? `${base}\0${query}` : base;
}

const key = 'aexus.mainPages.v1';
export const ADE_MAIN_PAGES_BACKUP_KEY = 'aexus.mainPagesBackup.v2';
const PROFILE_BACKUP_DEBOUNCE_MS = 500;
const EditorTabMoveToPageMenuId = MenuId.for('aexus.editorTab.moveToPage');
const EditorTabCopyToPageMenuId = MenuId.for('aexus.editorTab.copyToPage');
const RENAME_SESSION_TAB_CMD = 'aexus.editorTab.renameSession';
const PIN_SESSION_TAB_CMD = 'aexus.editorTab.pin';
const UNPIN_SESSION_TAB_CMD = 'aexus.editorTab.unpin';
interface Page { name: string; groups: number[]; active: number }
interface Tab { id: number; editor: EditorInput }

interface IPersistedPageTabBackup {
	readonly kind: 'session' | 'file';
	readonly uri: string;
	readonly label: string;
	readonly engineId?: string;
	readonly projectUri?: string;
	readonly nativeId?: string;
	readonly provisional?: boolean;
	readonly codexHostQuery?: string;
	readonly sticky: boolean;
	readonly active?: boolean;
}

interface IPersistedPageBackup {
	readonly name: string;
	readonly tabs: readonly IPersistedPageTabBackup[];
}

interface IAdeMainPagesBackupV2 {
	readonly version: 2;
	readonly updatedAt: number;
	readonly activePageIndex: number;
	readonly pages: readonly IPersistedPageBackup[];
}

function tryGetOptional<T>(factory: IInstantiationService, identifier: ServiceIdentifier<T>): T | undefined {
	try {
		return factory.invokeFunction(acc => acc.get(identifier));
	} catch {
		return undefined;
	}
}

function findElementByClass(root: Element | undefined, cls: string): HTMLElement | undefined {
	if (!root) { return undefined; }
	for (let i = 0; i < root.children.length; i++) {
		const child = root.children[i];
		if (child.classList.contains(cls)) { return child as HTMLElement; }
		const nested = findElementByClass(child, cls);
		if (nested) { return nested; }
	}
	return undefined;
}

function tabKey(editor: EditorInput) {
	return sessionKey(editor) ?? editor.resource?.toString();
}

function describeTab({ editor }: Tab, group?: IEditorGroup, interrupted?: IAdeInterruptedSessionsService) {
	return {
		title: editor.getName(),
		uri: tabKey(editor),
		pinned: Boolean(group?.isSticky?.(editor)),
		interrupted: Boolean(interrupted?.isEditorInterrupted(editor)),
	};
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
		pinned: true, sticky: Boolean(source.isSticky?.(editor)), preserveFocus: true, activation: EditorActivation.PRESERVE,
		inactive: placeholder ? target.activeEditor !== placeholder : target.count > 0,
	})) { throw new Error(`Could not move ${editor.getName()}`); }
}

export class AdePages extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'aexus.mainPages';
	private readonly part: MainEditorPart;
	private partDisposing = false;
	private readonly menus: ContextMenuService;
	private readonly button = $('button.ade-page-switch', { type: 'button', 'aria-haspopup': 'menu' },
		$('span.codicon.codicon-more'));
	private pages: Page[] = [];
	private current!: Page;
	private creating = false;
	private closingPage = false;
	private readonly renderSoon = this._register(new RunOnceScheduler(() => this.render(), 0));
	private readonly loadSoon = this._register(new RunOnceScheduler(() => this.loadTab(), 0));
	private lastEditorCloseAt = 0;
	private readonly backupSoon = this._register(new RunOnceScheduler(() => this.flushProfileBackup(), PROFILE_BACKUP_DEBOUNCE_MS));
	private readonly categories = new Sequencer();
	private readonly deduplicate = this._register(new RunOnceScheduler(() => this.removeDuplicates(), 0));
	private readonly opening = new Set<EditorInput>();
	private renamePopover: DisposableStore | undefined;
	private readonly tabContextSubmenus = this._register(new MutableDisposable<DisposableStore>());
	private lastContextTabNode: HTMLElement | undefined;
	private readonly interrupted: IAdeInterruptedSessionsService | undefined;
	private readonly lifecycle: ILifecycleService | undefined;
	private readonly contextService: IWorkspaceContextService | undefined;
	private readonly uriIdentity: IUriIdentityService | undefined;
	private hadSavedWorkspacePages = false;
	private backupReady = false;
	private restoringFromBackup = false;
	private userClosedAfterBoot = false;
	private backupRestorePromise: Promise<void> | undefined;

	constructor(
		@IEditorGroupsService groups: IEditorGroupsService,
		@IEditorService private readonly editors: IEditorService,
		@IStorageService private readonly storage: IStorageService,
		@IInstantiationService private readonly factory: IInstantiationService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@IQuickInputService private readonly quick: IQuickInputService,
		@IMenuService private readonly menuService: IMenuService,
		@INotificationService private readonly notifications: INotificationService,
		@IDialogService private readonly dialogs: IDialogService,
	) {
		super();
		this.interrupted = tryGetOptional(factory, IAdeInterruptedSessionsService);
		this.lifecycle = tryGetOptional(factory, ILifecycleService);
		this.contextService = tryGetOptional(factory, IWorkspaceContextService);
		this.uriIdentity = tryGetOptional(factory, IUriIdentityService);
		this._register(registerEditorTabQuickPinPredicate(editor => Boolean(sessionKey(editor))));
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
		this.hadSavedWorkspacePages = this.pages.length > 0;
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
		this._register(part.onWillDispose(() => { this.partDisposing = true; }));
		this._register(part.onDidChangeActiveGroup(group => {
			if (this.closingPage || this.partDisposing) { return; }
			const page = this.owner(group.id);
			if (!page) { return; }
			const changed = this.current !== page;
			this.current = page;
			page.active = group.id;
			if (changed) { this.show(); }
			this.save();
			this.scheduleLoadTab();
		}));
		this._register(part.onDidRemoveGroup(group => {
			if (this.partDisposing) { return; }
			const page = this.owner(group.id);
			if (!page) { return; }
			if (this.backupReady && !this.restoringFromBackup) {
				this.userClosedAfterBoot = true;
			}
			page.groups = page.groups.filter(id => id !== group.id);
			if (!page.groups.length) {
				const idx = this.pages.indexOf(page);
				if (idx >= 0) { this.pages.splice(idx, 1); }
			} else if (!page.groups.includes(page.active)) {
				page.active = page.groups[0];
			}
			if (!this.closingPage && this.pages.length) {
				this.current = this.owner(part.activeGroup.id) ?? this.pages[0];
				this.show();
				this.save();
			}
		}));
		this._register(part.onDidChangeGroupMaximized(maximized => {
			if (!maximized && this.pages.length > 1) { this.show(); }
		}));
		this._register(CommandsRegistry.registerCommand('aexus.pages', (_accessor, verb: string, name?: string, value?: string, rows?: IAdeEngineSession[], cliArgs?: string[]) => this.run(verb, name, value, rows, cliArgs)));
		if (this.interrupted) {
			this._register(this.interrupted.onDidChange(() => this.renderSoon.schedule()));
		}
		if (this.sessions.onDidChangeSessionTitle) {
			this._register(this.sessions.onDidChangeSessionTitle(() => this.deduplicate.schedule()));
		}
		if (this.lifecycle) {
			this._register(this.lifecycle.onWillShutdown(() => this.flushProfileBackup()));
		}
		this.registerTabContextMenus();
		this.updateGroups();
		if (this.pages.length > 1 || this.part.groups.some(g => g.pageHidden)) { this.show(); }
		this.render();
		this.backupRestorePromise = part.whenRestored.then(async () => {
			await this.restoreFromProfileBackupIfEmpty();
			if (this._store.isDisposed) { return; }
			this.backupReady = true;
			if (this.pages.length > 1 || this.pages.some(p => this.tabs(p).length > 0)) {
				this.scheduleProfileBackup();
			}
			this.deduplicate.schedule();
			this.scheduleLoadTab();
		});
	}

	private scheduleLoadTab(): void {
		if (this.restoringFromBackup) { return; }
		const inCloseBurst = (Date.now() - this.lastEditorCloseAt) < 300;
		this.loadSoon.schedule(inCloseBurst ? 120 : 0);
	}

	private watch(group: IEditorGroup): void {
		const store = new DisposableStore();
		store.add(group.onDidModelChange(e => {
			if (e.kind === GroupModelChangeKind.EDITOR_OPEN || e.kind === GroupModelChangeKind.EDITOR_LABEL) {
				this.deduplicate.schedule();
			}
			if (e.kind === GroupModelChangeKind.EDITOR_CLOSE) {
				if (!e.editor || !this.opening.has(e.editor)) {
					this.lastEditorCloseAt = Date.now();
				}
				if (this.backupReady && !this.restoringFromBackup) {
					this.userClosedAfterBoot = true;
				}
			}
			if (e.kind === GroupModelChangeKind.EDITOR_OPEN || e.kind === GroupModelChangeKind.EDITOR_CLOSE) { this.renderSoon.schedule(); }
			if (
				e.kind === GroupModelChangeKind.EDITOR_OPEN
				|| e.kind === GroupModelChangeKind.EDITOR_CLOSE
				|| e.kind === GroupModelChangeKind.EDITOR_STICKY
				|| e.kind === GroupModelChangeKind.EDITOR_MOVE
				|| e.kind === GroupModelChangeKind.EDITOR_LABEL
			) {
				this.scheduleProfileBackup();
			}
		}));
		store.add(group.onDidActiveEditorChange(() => {
			this.scheduleLoadTab();
			this.scheduleProfileBackup();
		}));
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
		this.scheduleProfileBackup();
		this.renderSoon.schedule();
	}

	private canUseProfileBackup(): boolean {
		const primaryRaw = this.storage.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE)?.trim();
		if (!primaryRaw) {
			return true;
		}
		const currentConfig = this.contextService?.getWorkspace().configuration;
		if (!currentConfig) {
			return false;
		}
		if (this.uriIdentity) {
			try {
				return this.uriIdentity.extUri.isEqual(currentConfig, URI.parse(primaryRaw));
			} catch {
				return currentConfig.toString() === primaryRaw;
			}
		}
		return currentConfig.toString() === primaryRaw;
	}

	private scheduleProfileBackup(): void {
		if (!this.backupReady || this.restoringFromBackup || this._store.isDisposed) {
			return;
		}
		this.backupSoon.schedule();
	}

	private buildProfileBackupSnapshot(): IAdeMainPagesBackupV2 {
		const pages: IPersistedPageBackup[] = this.pages.map(page => {
			const tabs: IPersistedPageTabBackup[] = [];
			const seenKeys = new Set<string>();
			for (const { id, editor } of this.listedTabs(page)) {
				const group = this.part.getGroup(id);
				const sticky = Boolean(group?.isSticky?.(editor));
				const active = group?.activeEditor === editor;
				const sKey = sessionKey(editor);
				if (sKey) {
					const dedupKey = editorDedupKey(editor) ?? sKey;
					if (seenKeys.has(dedupKey)) {
						continue;
					}
					seenKeys.add(dedupKey);
					const codexHostQuery = editorCodexHostQuery(editor) || undefined;
					if (editor instanceof AdePageTab) {
						tabs.push({
							kind: 'session',
							uri: sKey,
							label: editor.getName() || editor.session.label,
							engineId: editor.session.engineId,
							projectUri: editor.session.projectUri.toString(),
							nativeId: editor.session.nativeId,
							provisional: editor.session.provisional,
							...(codexHostQuery ? { codexHostQuery } : {}),
							sticky,
							active,
						});
					} else {
						const parsed = URI.parse(sKey);
						const meta = this.sessions.getSessionMeta?.(parsed);
						const provisional = isProvisionalDraftEditor(editor) || meta?.provisional || undefined;
						const nativeId = meta?.nativeId || (parsed.scheme === 'aexus-codex' ? sanitizeCodexConversationId(parsed.path.replace(/^\/+/, '')) : undefined);
						tabs.push({
							kind: 'session',
							uri: sKey,
							label: this.sessions.getSessionTitle?.(parsed) || editor.getName() || meta?.label || sKey,
							engineId: meta?.engineId || parsed.scheme,
							projectUri: meta?.projectUri?.toString() || URI.from({ scheme: Schemas.file, path: '/' }).toString(),
							nativeId,
							...(provisional ? { provisional } : {}),
							...(codexHostQuery ? { codexHostQuery } : {}),
							sticky,
							active,
						});
					}
				} else if (
					editor.resource
					&& (editor.resource.scheme === Schemas.file || editor.resource.scheme === 'aexus-ssh' || editor.resource.scheme === Schemas.vscodeRemote)
				) {
					const fKey = editor.resource.toString();
					if (seenKeys.has(fKey)) {
						continue;
					}
					seenKeys.add(fKey);
					tabs.push({
						kind: 'file',
						uri: fKey,
						label: editor.getName() || basename(editor.resource),
						sticky,
						active,
					});
				}
			}
			return { name: page.name, tabs };
		});
		const activePageIndex = Math.max(0, this.pages.indexOf(this.current));
		return {
			version: 2,
			updatedAt: Date.now(),
			activePageIndex,
			pages,
		};
	}

	private flushProfileBackup(): void {
		if (!this.backupReady || this.restoringFromBackup || this._store.isDisposed) {
			return;
		}
		if (!this.canUseProfileBackup()) {
			return;
		}
		const snapshot = this.buildProfileBackupSnapshot();
		const totalTabs = snapshot.pages.reduce((sum, p) => sum + p.tabs.length, 0);
		if (snapshot.pages.length <= 1 && totalTabs === 0 && !this.userClosedAfterBoot) {
			const existing = this.storage.getObject<IAdeMainPagesBackupV2>(ADE_MAIN_PAGES_BACKUP_KEY, StorageScope.PROFILE);
			const existingTabs = Array.isArray(existing?.pages)
				? existing.pages.reduce((sum, p) => sum + (Array.isArray(p?.tabs) ? p.tabs.length : 0), 0)
				: 0;
			if (existing && (existing.pages.length > 1 || existingTabs > 0)) {
				return;
			}
		}
		this.storage.store(ADE_MAIN_PAGES_BACKUP_KEY, snapshot, StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	private async restoreFromProfileBackupIfEmpty(): Promise<void> {
		if (this._store.isDisposed || this.hadSavedWorkspacePages) {
			return;
		}
		if (this.pages.length > 1 || (this.pages[0] && this.tabs(this.pages[0]).length > 0)) {
			return;
		}
		if (!this.canUseProfileBackup()) {
			return;
		}
		const backup = this.storage.getObject<IAdeMainPagesBackupV2>(ADE_MAIN_PAGES_BACKUP_KEY, StorageScope.PROFILE);
		if (!backup || backup.version !== 2 || !Array.isArray(backup.pages) || backup.pages.length === 0) {
			return;
		}
		const backupTotalTabs = backup.pages.reduce((sum, p) => sum + (Array.isArray(p?.tabs) ? p.tabs.length : 0), 0);
		if (backup.pages.length <= 1 && backupTotalTabs === 0) {
			return;
		}

		this.restoringFromBackup = true;
		try {
			const rawIdx = typeof backup.activePageIndex === 'number' ? backup.activePageIndex : 0;
			const activeIdx = Math.max(0, Math.min(rawIdx, backup.pages.length - 1));
			const restoredPages: Page[] = [];

			// Create all pages first and apply page visibility BEFORE opening tabs so non-active pages
			// already have `pageHidden === true` and never eagerly hydrate panes during backup recovery.
			for (let pageIdx = 0; pageIdx < backup.pages.length; pageIdx++) {
				const savedPage = backup.pages[pageIdx];
				const desiredName = (typeof savedPage?.name === 'string' && savedPage.name.trim()) ? savedPage.name.trim() : adeBi('Page', '页面');
				let page: Page;
				if (pageIdx === 0 && this.pages[0]) {
					page = this.pages[0];
					page.name = desiredName;
				} else {
					page = this.create(desiredName, true);
				}
				restoredPages.push(page);
			}

			if (restoredPages.length > 0) {
				this.current = restoredPages[activeIdx];
				const activeGroup = this.group(this.current);
				this.part.activateGroup(activeGroup, true);
				this.show();
			}

			for (let pageIdx = 0; pageIdx < backup.pages.length; pageIdx++) {
				const savedPage = backup.pages[pageIdx];
				const isActivePage = pageIdx === activeIdx;
				const targetGroup = this.group(restoredPages[pageIdx]);
				const savedTabs = Array.isArray(savedPage?.tabs) ? savedPage.tabs : [];
				let desiredActiveInput: EditorInput | undefined;
				let desiredActiveSticky = false;
				for (const savedTab of savedTabs) {
					if (!savedTab || typeof savedTab.uri !== 'string' || !savedTab.uri.trim()) {
						continue;
					}
					const sticky = Boolean(savedTab.sticky);
					if (savedTab.kind === 'session') {
						let resource: URI;
						let projectUri: URI;
						try {
							resource = URI.parse(savedTab.uri);
							projectUri = savedTab.projectUri ? URI.parse(savedTab.projectUri) : URI.from({ scheme: Schemas.file, path: '/' });
						} catch {
							continue;
						}
						const codexHostQuery = normalizeCodexHostQuery(savedTab.codexHostQuery) || undefined;
						const tabInput = this.factory.createInstance(AdePageTab, {
							resource,
							projectUri,
							label: savedTab.label || resource.path,
							engineId: savedTab.engineId || resource.scheme,
							nativeId: savedTab.nativeId,
							provisional: Boolean(savedTab.provisional),
							...(codexHostQuery ? { codexHostQuery } : {}),
							hibernated: true,
						});
						await targetGroup.openEditor(tabInput, {
							index: targetGroup.count,
							pinned: true,
							sticky,
							inactive: !isActivePage || targetGroup.count > 0,
							preserveFocus: true,
							activation: EditorActivation.PRESERVE,
						});
						if (sticky) {
							targetGroup.stickEditor?.(tabInput);
						}
						if (savedTab.active) {
							desiredActiveInput = tabInput;
							desiredActiveSticky = sticky;
						}
					} else if (savedTab.kind === 'file') {
						try {
							const fileUri = URI.parse(savedTab.uri);
							const pane = await this.editors.openEditor({
								resource: fileUri,
								options: {
									index: targetGroup.count,
									pinned: true,
									sticky,
									inactive: !isActivePage || targetGroup.count > 0,
									preserveFocus: true,
									activation: EditorActivation.PRESERVE,
								},
							}, targetGroup);
							const opened = pane?.input ?? targetGroup.editors.find(e => e.resource?.toString() === fileUri.toString());
							if (opened && sticky) {
								targetGroup.stickEditor?.(opened);
							}
							if (opened && savedTab.active) {
								desiredActiveInput = opened;
								desiredActiveSticky = sticky;
							}
						} catch {
							// Best-effort file recovery: ignore files deleted since backup.
						}
					}
				}
				if (desiredActiveInput && targetGroup.activeEditor !== desiredActiveInput) {
					// On hidden groups (`pageHidden === true`), EditorGroupView defers pane hydration while
					// still updating `model.activeEditor` + tab-strip selection so saved tab #2+ reveals cleanly!
					await targetGroup.openEditor(desiredActiveInput, {
						pinned: true,
						sticky: desiredActiveSticky,
						preserveFocus: true,
						activation: EditorActivation.PRESERVE,
					});
				}
			}

			this.save();
		} finally {
			this.restoringFromBackup = false;
		}
	}

	waitForRestoredForTest(): Promise<void> {
		return this.backupRestorePromise ?? Promise.resolve();
	}

	flushProfileBackupForTest(): void {
		this.flushProfileBackup();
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
		const base = title.trim() || adeBi('Page', '页面');
		let name = base;
		for (let n = 2; this.pages.some(p => p.name === name); n++) { name = base + ' ' + n; }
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

	private async confirmClose(page: Page): Promise<void> {
		if (this.pages.length <= 1 || !this.pages.includes(page)) { return; }
		const tabs = this.listedTabs(page);
		const pinnedCount = tabs.filter(t => this.part.getGroup(t.id)?.isSticky?.(t.editor)).length;
		const detailParts: string[] = [];
		if (tabs.length > 0) {
			detailParts.push(adeBi(
				pinnedCount > 0
					? `This page has ${tabs.length} open tab(s) (${pinnedCount} pinned).`
					: `This page has ${tabs.length} open tab(s).`,
				pinnedCount > 0
					? `该页面当前有 ${tabs.length} 个已打开的标签（含 ${pinnedCount} 个固定标签）。`
					: `该页面当前有 ${tabs.length} 个已打开的标签。`,
			));
		}
		detailParts.push(adeBi(
			'Closing the page removes it from the page list, while all session histories remain safely preserved.',
			'关闭页面仅会将其从页面列表中移除，所有会话历史都会完整保留，可随时重新打开。',
		));
		const { confirmed } = await this.dialogs.confirm({
			type: 'warning',
			message: adeBi(`Close page "${page.name}"?`, `确定要关闭页面“${page.name}”吗？`),
			detail: detailParts.join(' '),
			primaryButton: adeBi('&&Close Page', '确认关闭(&&C)'),
			cancelButton: adeBi('Cancel', '取消'),
		});
		if (confirmed) {
			await this.close(page);
		}
	}

	private async close(page: Page): Promise<void> {
		if (this.pages.length === 1 || !this.pages.includes(page)) { return; }
		const wasCurrent = page === this.current;
		const prevCurrent = this.current;
		const oldIndex = this.pages.indexOf(page);
		this.closingPage = true;
		try {
			for (const id of [...page.groups]) {
				const group = this.part.getGroup(id);
				if (!group || !await group.closeAllEditors({ excludeSticky: false })) { return; }
				if (this.part.getGroup(id)?.isEmpty) { this.part.removeGroup(id); }
			}
		} finally {
			this.closingPage = false;
			if (this.pages.length) {
				const closed = !this.pages.includes(page);
				const next = closed
					? (wasCurrent ? this.pages[Math.min(oldIndex, this.pages.length - 1)] : (this.pages.includes(prevCurrent) ? prevCurrent : this.pages[0]))
					: (this.pages.includes(prevCurrent) ? prevCurrent : this.pages[0]);
				this.current = next;
				if (closed || this.owner(this.part.activeGroup.id) !== next) {
					this.select(next);
				}
				this.show();
				this.save();
			}
		}
	}

	private movePageToIndex(page: Page, targetIndex: number): void {
		const from = this.pages.indexOf(page);
		const to = Math.max(0, Math.min(targetIndex, this.pages.length - 1));
		if (from < 0 || to < 0 || from === to) { return; }
		this.pages.splice(from, 1);
		this.pages.splice(to, 0, page);
		this.save();
	}

	private reorder(source: Page, target: Page): void {
		const from = this.pages.indexOf(source);
		const to = this.pages.indexOf(target);
		if (from < 0 || to < 0 || from === to) { return; }
		this.movePageToIndex(source, to);
	}

	private orderPages(names: string[]): void {
		if (!names.length) { return; }
		const seen = new Set<string>();
		const ordered: Page[] = [];
		for (const raw of names) {
			const page = this.pages.find(p => p.name === raw);
			if (!page) { throw new Error(`Unknown page: ${raw}`); }
			if (seen.has(page.name)) { throw new Error(`Duplicate page name: ${raw}`); }
			seen.add(page.name);
			ordered.push(page);
		}
		for (const page of this.pages) {
			if (!seen.has(page.name)) { ordered.push(page); }
		}
		this.pages = ordered;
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
			const info = describeTab(tab, this.part.getGroup(tab.id));
			if (sourcePage === page) {
				skipped.push({ ref: typeof request === 'string' ? request : info.uri ?? info.title, reason: 'already-on-target' });
				first ??= tab;
				continue;
			}

			const source = this.part.getGroup(tab.id)!;
			const moveKey = editorDedupKey(tab.editor) ?? tabKey(tab.editor);
			const duplicate = moveKey ? this.listedTabs(page).find(t => (editorDedupKey(t.editor) ?? tabKey(t.editor)) === moveKey) : undefined;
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

	private async resolveSessionForEditor(editor: EditorInput): Promise<IAdeEngineSession | undefined> {
		const key = sessionKey(editor);
		if (!key) { return undefined; }
		const resource = URI.parse(key);
		const codexHostQuery = editorCodexHostQuery(editor) || undefined;
		const provisional = editor instanceof AdePageTab
			? editor.session.provisional
			: (isProvisionalDraftEditor(editor) || undefined);
		if (editor instanceof AdePageTab) {
			return { ...editor.session, ...(codexHostQuery ? { codexHostQuery } : {}), label: this.sessions.getSessionTitle?.(resource) || editor.session.label };
		}
		const meta = this.sessions.getSessionMeta?.(resource);
		if (meta) {
			return { ...meta, ...(provisional ? { provisional } : {}), ...(codexHostQuery ? { codexHostQuery } : {}), label: this.sessions.getSessionTitle?.(resource) || meta.label || editor.getName() };
		}
		const info = await Promise.resolve(this.factory.invokeFunction(accessor => {
			try {
				return accessor.get(ICommandService).executeCommand<Partial<IAdeEngineSession> | undefined>('aexus.agentEngines.info', resource);
			} catch {
				return undefined;
			}
		})).catch(() => undefined);
		return {
			...info,
			...(provisional ? { provisional } : {}),
			...(codexHostQuery ? { codexHostQuery } : {}),
			resource,
			label: this.sessions.getSessionTitle?.(resource) || info?.label || editor.getName(),
			engineId: info?.engineId || resource.scheme,
			projectUri: info?.projectUri ? URI.revive(info.projectUri) : URI.from({ scheme: Schemas.file, path: '/' }),
		};
	}

	private async copyTabs({ target, refs, from, create, switched }: ReturnType<typeof parseMove>, explicitTabs?: Tab[]) {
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

		const copied: (ReturnType<typeof describeTab> & { fromPage: string })[] = [];
		const skipped: { ref: string; reason: 'not-found' | 'ambiguous' | 'already-on-target' | 'not-session' }[] = [];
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
			const info = describeTab(tab, this.part.getGroup(tab.id));
			const uri = editorDedupKey(tab.editor);
			if (!uri) {
				skipped.push({ ref: typeof request === 'string' ? request : info.uri ?? info.title, reason: 'not-session' });
				continue;
			}
			const onTarget = this.openSessionsOnPage(page).get(uri);
			if (onTarget || sourcePage === page) {
				skipped.push({ ref: typeof request === 'string' ? request : info.uri ?? info.title, reason: 'already-on-target' });
				first ??= onTarget ?? tab;
				continue;
			}
			const session = await this.resolveSessionForEditor(tab.editor);
			if (!session) {
				skipped.push({ ref: typeof request === 'string' ? request : info.uri ?? info.title, reason: 'not-session' });
				continue;
			}
			const sticky = Boolean(this.part.getGroup(tab.id)?.isSticky?.(tab.editor));
			const destination = this.group(page);
			const copyTab = this.factory.createInstance(AdePageTab, session);
			await destination.openEditor(copyTab, {
				index: destination.count,
				pinned: true,
				sticky,
				inactive: destination.count > 0,
				preserveFocus: true,
				activation: EditorActivation.PRESERVE,
			});
			if (sticky) {
				destination.stickEditor?.(copyTab);
			}
			first ??= { id: destination.id, editor: copyTab };
			copied.push({ ...info, fromPage: sourcePage.name });
		}
		if (switched) {
			if (first) { page.active = first.id; }
			this.select(page);
			if (first) { await this.part.getGroup(first.id)!.openEditor(first.editor, { pinned: true }); }
		}
		return { toPage: page.name, created: !existing, switched, fromPages: [...new Set(copied.map(c => c.fromPage))], copied, skipped, pages: this.listPages() };
	}

	private resolveContextTab(arg1?: unknown, arg2?: unknown): Tab | undefined {
		const ctx = [arg1, arg2].find(isEditorCommandsContext);
		if (ctx) {
			const group = this.part.getGroup(ctx.groupId);
			const editor = ctx.editorIndex !== undefined ? group?.getEditorByIndex(ctx.editorIndex) : (group?.activeEditor ?? undefined);
			if (group && editor) { return { id: group.id, editor }; }
		}
		const group = this.part.activeGroup;
		return group.activeEditor ? { id: group.id, editor: group.activeEditor } : undefined;
	}

	private registerTabContextMenus(): void {
		this._register(CommandsRegistry.registerCommand(RENAME_SESSION_TAB_CMD, (_accessor, arg1?: unknown, arg2?: unknown) => {
			const tab = this.resolveContextTab(arg1, arg2);
			if (!tab) { return; }
			const key = sessionKey(tab.editor);
			if (!key) { return; }
			const anchor = this.lastContextTabNode?.isConnected ? this.lastContextTabNode : this.button;
			this.promptSessionRename(tab.editor, URI.parse(key), anchor);
		}));
		this._register(CommandsRegistry.registerCommand(PIN_SESSION_TAB_CMD, (_accessor, arg1?: unknown, arg2?: unknown) => {
			const tab = this.resolveContextTab(arg1, arg2);
			if (!tab) { return; }
			this.part.getGroup(tab.id)?.stickEditor?.(tab.editor);
		}));
		this._register(CommandsRegistry.registerCommand(UNPIN_SESSION_TAB_CMD, (_accessor, arg1?: unknown, arg2?: unknown) => {
			const tab = this.resolveContextTab(arg1, arg2);
			if (!tab) { return; }
			this.part.getGroup(tab.id)?.unstickEditor?.(tab.editor);
		}));

		this._register(MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
			command: {
				id: RENAME_SESSION_TAB_CMD,
				title: adeBi('Rename Session', '重命名会话'),
			},
			group: '1_ade_session',
			order: 1,
			when: ContextKeyExpr.has('adeSessionTab'),
		}));
		this._register(MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
			command: {
				id: PIN_SESSION_TAB_CMD,
				title: adeBi('Pin Tab', '固定标签'),
			},
			group: '1_ade_session',
			order: 1.5,
			when: ContextKeyExpr.and(ContextKeyExpr.has('adeSessionTab'), ContextKeyExpr.not('adeSessionTabSticky')),
		}));
		this._register(MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
			command: {
				id: UNPIN_SESSION_TAB_CMD,
				title: adeBi('Unpin Tab', '取消固定'),
			},
			group: '1_ade_session',
			order: 1.5,
			when: ContextKeyExpr.has('adeSessionTabSticky'),
		}));
		this._register(MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
			submenu: EditorTabMoveToPageMenuId,
			title: adeBi('Move to Page', '移动到页面'),
			group: '1_ade_session',
			order: 2,
			when: ContextKeyExpr.has('adeTabOnPage'),
		}));
		this._register(MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
			submenu: EditorTabCopyToPageMenuId,
			title: adeBi('Copy to Page', '复制到页面'),
			group: '1_ade_session',
			order: 3,
			when: ContextKeyExpr.has('adeSessionTab'),
		}));

		this._register(registerEditorTabContextMenuHook((editor, group, tabNode, contextKeyService) => {
			const page = this.owner(group.id);
			const key = sessionKey(editor);
			const isSticky = Boolean(key && group.isSticky?.(editor));
			contextKeyService.createKey('adeSessionTab', Boolean(key)).set(Boolean(key));
			contextKeyService.createKey('adeSessionTabSticky', isSticky).set(isSticky);
			contextKeyService.createKey('adeTabOnPage', Boolean(page)).set(Boolean(page));
			this.lastContextTabNode = tabNode;

			const subStore = new DisposableStore();
			this.tabContextSubmenus.value = subStore;
			const others = this.pages.filter(p => p !== page);

			const addTarget = (menuId: MenuId, cmdId: string, title: string, groupName: string, order: number, run: (tab: Tab) => Promise<unknown> | void) => {
				subStore.add(CommandsRegistry.registerCommand(cmdId, (_accessor, arg1?: unknown, arg2?: unknown) => {
					const clicked = this.resolveContextTab(arg1, arg2);
					if (clicked) { return run(clicked); }
					return undefined;
				}));
				subStore.add(MenuRegistry.appendMenuItem(menuId, {
					command: { id: cmdId, title },
					group: groupName,
					order,
				}));
			};

			others.forEach((p, idx) => {
				const label = `${p.name}  ·  ${this.listedTabs(p).length}`;
				addTarget(
					EditorTabMoveToPageMenuId,
					`aexus.editorTab.moveToPage.${p.active}`,
					label,
					'1_pages',
					idx,
					tab => this.moveTabs({ target: p.name, refs: [], from: new Set(), create: false, switched: false }, [tab]),
				);
				addTarget(
					EditorTabCopyToPageMenuId,
					`aexus.editorTab.copyToPage.${p.active}`,
					label,
					'1_pages',
					idx,
					tab => this.copyTabs({ target: p.name, refs: [], from: new Set(), create: false, switched: false }, [tab]),
				);
			});

			addTarget(
				EditorTabMoveToPageMenuId,
				'aexus.editorTab.moveToPage.new',
				adeBi('New page', '新建主页面'),
				'2_new',
				1,
				tab => {
					const dest = this.create(undefined, true);
					return this.moveTabs({ target: dest.name, refs: [], from: new Set(), create: false, switched: false }, [tab]);
				},
			);
			addTarget(
				EditorTabCopyToPageMenuId,
				'aexus.editorTab.copyToPage.new',
				adeBi('New page', '新建主页面'),
				'2_new',
				1,
				tab => {
					const dest = this.create(undefined, true);
					return this.copyTabs({ target: dest.name, refs: [], from: new Set(), create: false, switched: false }, [tab]);
				},
			);
		}));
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
			const key = editorDedupKey(tab.editor);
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

	private findSingletonOnOtherPages(currentPage: Page, dedupKey: string): Tab | undefined {
		for (const page of this.pages) {
			if (page === currentPage) { continue; }
			for (const tab of this.tabs(page)) {
				if (isSingletonSessionEditor(tab.editor) && editorDedupKey(tab.editor) === dedupKey) {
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
		const resolved = new Set(tabs.filter(({ editor }) => !(editor instanceof AdePageTab)).map(({ editor }) => editorDedupKey(editor)));
		return tabs.filter(({ editor }) => !(editor instanceof AdePageTab) || !resolved.has(editorDedupKey(editor)));
	}

	// Allow the same session to stay open across multiple pages; only deduplicate
	// redundant placeholders or duplicate singleton tabs within the same page.
	private async removeDuplicates(): Promise<void> {
		for (const page of this.pages) {
			const open = this.openSessionsOnPage(page);
			for (const { id, editor } of this.tabs(page)) {
				const key = editorDedupKey(editor);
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
		if (this.restoringFromBackup) { return; }
		const group = this.part.activeGroup;
		const tab = group.activeEditor;
		if (!(tab instanceof AdePageTab) || this.opening.has(tab)) { return; }
		const index = group.getIndexOfEditor(tab);
		const sticky = Boolean(group.isSticky?.(tab));
		this.opening.add(tab);
		try {
			const dedupKey = editorDedupKey(tab);
			const page = this.owner(group.id) ?? this.current;
			// 1. If already resolved on this same page, reveal it and close this placeholder.
			const onSamePage = dedupKey && this.openSessionsOnPage(page).get(dedupKey);
			if (onSamePage && onSamePage.editor !== tab) {
				await this.part.getGroup(onSamePage.id)?.openEditor(onSamePage.editor, { pinned: true });
				if (tab.session.resource.scheme === 'aexus-codex' && !tab.session.unmaterialized && !tab.session.provisional) {
					navigateCodexEditorToConversation(onSamePage.editor, tab.session.nativeId ?? tab.session.resource);
				}
				await group.closeEditor(tab, { preserveFocus: true });
				return;
			}
			// 2. If a single-instance panel (Claude/Codex/Pi/OpenCode/Kilo) is live on another page,
			//    borrow it seamlessly while leaving a lightweight placeholder on that hidden page.
			const otherSingleton = dedupKey && this.findSingletonOnOtherPages(page, dedupKey);
			if (otherSingleton) {
				const sourceGroup = this.part.getGroup(otherSingleton.id);
				if (sourceGroup && await borrowSingletonSessionEditor(this.factory, sourceGroup, otherSingleton.editor, group, tab.session, index)) {
					if (sticky) {
						group.stickEditor?.(otherSingleton.editor);
					} else {
						group.unstickEditor?.(otherSingleton.editor);
					}
					if (tab.session.resource.scheme === 'aexus-codex' && !tab.session.unmaterialized && !tab.session.provisional) {
						navigateCodexEditorToConversation(otherSingleton.editor, tab.session.nativeId ?? tab.session.resource);
					}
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
				const found = candidateGroup.editors.find(e => !(e instanceof AdePageTab) && editorDedupKey(e) === dedupKey);
				if (found) {
					actualGroup = candidateGroup;
					actual = found;
					break;
				}
			}
			if (actual && actualGroup) {
				if (actualGroup === group) {
					group.moveEditor(actual, group, { index, pinned: true, sticky });
					if (sticky) { group.stickEditor?.(actual); }
					if (group.getIndexOfEditor(tab) >= 0) {
						await group.closeEditor(tab);
					}
				} else {
					await actualGroup.openEditor(actual, { pinned: true, sticky });
					if (sticky) { actualGroup.stickEditor?.(actual); }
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
		const args = cliArgs ?? [name, value].filter((arg): arg is string => arg !== undefined);
		switch (verb) {
			case 'list': break;
			case 'order':
				this.orderPages(args);
				break;
			case 'new': {
				const names = args.filter(arg => arg !== '--background');
				if (names.length > 1 || names[0]?.startsWith('--')) { throw new Error('Expected page new [--background] [NAME]'); }
				this.create(names[0], args.includes('--background'));
				break;
			}
			case 'move': return this.moveTabs(parseMove(args));
			case 'copy': return this.copyTabs(parseMove(args));
			case 'project': await this.collectProject(name); break;
			case 'category': await this.categories.queue(() => this.openCategory(name!, rows!, value === '--background')); break;
			case 'retry': return this.loadTab();
			case 'reorder': {
				if (args.length >= 3 && args[2] !== 'before' && args[2] !== 'after') {
					this.orderPages(args);
					break;
				}
				if (!page) { throw new Error('Choose a page from page list'); }
				const destination = args[1] ?? value;
				if (!destination) { throw new Error('Choose a target page, position, or top/bottom/up/down'); }
				const from = this.pages.indexOf(page);
				if (destination === 'top') {
					this.movePageToIndex(page, 0);
				} else if (destination === 'bottom') {
					this.movePageToIndex(page, this.pages.length - 1);
				} else if (destination === 'up') {
					this.movePageToIndex(page, Math.max(0, from - 1));
				} else if (destination === 'down') {
					this.movePageToIndex(page, Math.min(this.pages.length - 1, from + 1));
				} else if (/^\d+$/.test(destination)) {
					const pos = Number(destination);
					if (pos < 1) { throw new Error('Page position must be >= 1'); }
					this.movePageToIndex(page, Math.min(pos - 1, this.pages.length - 1));
				} else {
					const target = this.pages.find(p => p.name === destination);
					if (!target) { throw new Error('Choose a target page, position, or top/bottom/up/down'); }
					const placement = args[2];
					if (placement === 'before' || placement === 'after') {
						if (target !== page) {
							const rest = this.pages.filter(p => p !== page);
							this.movePageToIndex(page, rest.indexOf(target) + (placement === 'after' ? 1 : 0));
						}
					} else {
						this.reorder(page, target);
					}
				}
				break;
			}
			default:
				if (!page) { throw new Error('Choose a page from page list'); }
				switch (verb) {
					case 'switch': this.select(page); break;
					case 'rename': this.rename(page, value ?? ''); break;
					case 'close':
						if (value !== '--yes') { throw new Error('Page close requires --yes'); }
						await this.close(page);
						break;
					default: throw new Error('Unknown page command');
				}
		}
		return this.listPages();
	}

	private pageInterruptedCount(page: Page): number {
		if (!this.interrupted) {
			return 0;
		}
		let count = 0;
		for (const tab of this.listedTabs(page)) {
			if (this.interrupted.isEditorInterrupted(tab.editor)) {
				count++;
			}
		}
		return count;
	}

	private listPages() {
		return this.pages.map((p, index) => {
			const tabs = this.listedTabs(p).map(tab => describeTab(tab, this.part.getGroup(tab.id), this.interrupted));
			const interruptedCount = tabs.filter(t => t.interrupted).length;
			return {
				name: p.name, active: p === this.current,
				position: index + 1, index, tabCount: tabs.length,
				interruptedCount,
				tabs,
			};
		});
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

	private promptInlineRename(options: {
		anchor: HTMLElement;
		title: string;
		ariaLabel: string;
		initialValue: string;
		align: 'left' | 'right';
		validate: (raw: string) => string | undefined;
		onCommit: (trimmed: string) => Promise<void> | void;
	}): void {
		this.closeRenamePopover();
		const win = getWindow(options.anchor);
		const doc = win.document;
		if (!doc.body) { return; }

		const store = new DisposableStore();
		this.renamePopover = store;

		const popover = append(doc.body, $('.ade-page-rename-popover', { role: 'dialog', 'aria-label': options.title }));
		const rect = options.anchor.getBoundingClientRect();
		const top = Math.max(8, Math.round((rect.height ? rect.bottom : 36) + 4));
		popover.style.top = `${top}px`;
		if (options.align === 'left') {
			const left = Math.max(8, Math.min(Math.round(rect.width ? rect.left : 12), Math.max(8, win.innerWidth - 232)));
			popover.style.left = `${left}px`;
		} else {
			const right = Math.max(8, Math.round(win.innerWidth - (rect.width ? rect.right : win.innerWidth - 12)));
			popover.style.right = `${right}px`;
		}

		append(popover, $('label.ade-page-rename-label', {}, options.title));
		const input = append(popover, $('input.ade-page-rename-input', {
			type: 'text',
			value: options.initialValue,
			'aria-label': options.ariaLabel,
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
		const updateValidation = (): string | undefined => {
			const err = options.validate(input.value);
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
			close(true);
			void Promise.resolve(options.onCommit(trimmed)).catch(error => {
				this.notifications.error(error instanceof Error ? error : String(error));
			});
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

	private promptName(page: Page): void {
		this.promptInlineRename({
			anchor: this.button,
			title: adeBi('Rename page', '重命名页面'),
			ariaLabel: adeBi('Page name', '页面名称'),
			initialValue: page.name,
			align: 'right',
			validate: raw => {
				const trimmed = raw.trim();
				if (!trimmed) { return adeBi('Page name cannot be empty.', '页面名称不能为空。'); }
				if (this.pages.some(p => p !== page && p.name === trimmed)) { return adeBi('Choose a unique page name.', '请使用不重复的页面名称。'); }
				return undefined;
			},
			onCommit: trimmed => {
				if (trimmed !== page.name && this.pages.includes(page)) {
					this.rename(page, trimmed);
				}
			},
		});
	}

	private promptSessionRename(editor: EditorInput, resource: URI, anchor: HTMLElement): void {
		const initialValue = this.sessions.getSessionTitle?.(resource) || editor.getName();
		this.promptInlineRename({
			anchor,
			title: adeBi('Rename session', '重命名会话'),
			ariaLabel: adeBi('Session name', '会话名称'),
			initialValue,
			align: 'left',
			validate: raw => raw.trim() ? undefined : adeBi('Session name cannot be empty.', '会话名称不能为空。'),
			onCommit: async trimmed => {
				if (trimmed !== initialValue) {
					await this.sessions.rename({ engineId: resource.scheme, resource }, trimmed);
				}
			},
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

	private attachPageMenuReorder(
		anchor: HTMLElement,
		store: DisposableStore,
		snapshot: readonly Page[],
		submenuReorderActions: ReadonlyMap<Page, { up: IAction; down: IAction; top: IAction; bottom: IAction }>,
		footerReorderActions?: { page: Page; up: IAction; down: IAction; top: IAction },
	): void {
		const win = getWindow(anchor);
		const doc = win.document;
		const menuRoot = findElementByClass(doc.body, 'ade-pages-menu');
		const list = findElementByClass(menuRoot, 'actions-container');
		if (!menuRoot || !list) { return; }

		const itemNodes = Array.from(list.children).filter(el => el.tagName === 'LI').slice(0, snapshot.length) as HTMLElement[];
		if (itemNodes.length !== snapshot.length) { return; }

		for (let i = 0; i < snapshot.length; i++) {
			const interruptedCount = this.pageInterruptedCount(snapshot[i]);
			if (interruptedCount > 0) {
				const li = itemNodes[i];
				li.classList.add('ade-page-has-interrupted');
				const labelEl = findElementByClass(li, 'action-label');
				if (labelEl) {
					const badge = $('span.ade-page-interrupted-badge', {
						'aria-label': adeBi(`${interruptedCount} interrupted session(s)`, `${interruptedCount} 个中断会话`),
					}, $('span.ade-page-interrupted-dot'), String(interruptedCount));
					labelEl.appendChild(badge);
				}
			}
		}

		if (snapshot.length <= 1) { return; }

		const rows = snapshot.map((page, i) => ({ page, li: itemNodes[i] }));
		const clearDropMarks = () => {
			for (const row of rows) {
				row.li.classList.remove('ade-page-drop-before', 'ade-page-drop-after', 'ade-page-dragging');
				row.li.style.transform = '';
			}
			menuRoot.classList.remove('is-dragging-page');
		};
		const syncReorderActionStates = () => {
			for (let idx = 0; idx < rows.length; idx++) {
				const rowPage = rows[idx].page;
				const sub = submenuReorderActions.get(rowPage);
				if (sub) {
					sub.up.enabled = idx > 0;
					sub.top.enabled = idx > 0;
					sub.down.enabled = idx < rows.length - 1;
					sub.bottom.enabled = idx < rows.length - 1;
				}
				if (footerReorderActions && footerReorderActions.page === rowPage) {
					footerReorderActions.up.enabled = idx > 0;
					footerReorderActions.top.enabled = idx > 0;
					footerReorderActions.down.enabled = idx < rows.length - 1;
				}
			}
		};
		const reorderDomRow = (from: number, to: number) => {
			const [moved] = rows.splice(from, 1);
			rows.splice(to, 0, moved);
			const nextSibling = to + 1 < rows.length ? rows[to + 1].li : (rows[to - 1]?.li.nextSibling ?? null);
			list.insertBefore(moved.li, nextSibling);
			syncReorderActionStates();
		};

		for (const row of rows) {
			const { page, li } = row;
			li.classList.add('ade-page-menu-row');
			const menuItem = findElementByClass(li, 'action-menu-item');
			if (menuItem && !findElementByClass(menuItem, 'ade-page-drag-grip')) {
				menuItem.prepend($('span.codicon.codicon-gripper.ade-page-drag-grip', { 'aria-hidden': 'true' }));
			}

			store.add(addDisposableListener(li, EventType.KEY_DOWN, e => {
				if (isHTMLElement(e.target) && e.target.closest('.monaco-submenu')) { return; }
				if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) { return; }
				if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') { return; }
				const from = rows.findIndex(r => r.page === page);
				const to = from + (e.key === 'ArrowUp' ? -1 : 1);
				if (from < 0 || to < 0 || to >= rows.length) { return; }
				EventHelper.stop(e, true);
				this.movePageToIndex(page, to);
				reorderDomRow(from, to);
				findElementByClass(li, 'action-menu-item')?.focus();
			}));

			store.add(addDisposableListener(li, EventType.POINTER_DOWN, e => {
				if (e.button !== 0 || !e.isPrimary) { return; }
				if (isHTMLElement(e.target) && e.target.closest('.monaco-submenu')) { return; }
				const startY = e.clientY;
				let dragging = false;
				let fromIndex = -1;
				let targetSlot = -1;
				let rowHeight = 0;
				let minDy = 0;
				let maxDy = 0;
				let baseRects: DOMRect[] = [];
				const dragStore = new DisposableStore();
				store.add(dragStore);

				const stopDrag = (commit: boolean) => {
					const wasDragging = dragging;
					dragging = false;
					if (wasDragging) {
						// BaseMenuActionViewItem executes items on MOUSE_UP (fired immediately after pointerup)
						// and CLICK; suppress both in capture phase so dropping never activates a row or closes the menu.
						const suppressMouseUp = addDisposableListener(win, EventType.MOUSE_UP, ev => {
							EventHelper.stop(ev, true);
							suppressMouseUp.dispose();
						}, true);
						const suppressClick = addDisposableListener(win, EventType.CLICK, ev => {
							EventHelper.stop(ev, true);
							suppressClick.dispose();
						}, true);
						const timer = win.setTimeout(() => {
							suppressMouseUp.dispose();
							suppressClick.dispose();
						}, 0);
						store.add({
							dispose: () => {
								win.clearTimeout(timer);
								suppressMouseUp.dispose();
								suppressClick.dispose();
							},
						});
					}
					clearDropMarks();
					if (commit && wasDragging && fromIndex >= 0 && targetSlot >= 0 && targetSlot !== fromIndex) {
						const currentFrom = rows.findIndex(r => r.page === page);
						const to = Math.max(0, Math.min(targetSlot, rows.length - 1));
						if (currentFrom >= 0 && to !== currentFrom) {
							this.movePageToIndex(page, to);
							reorderDomRow(currentFrom, to);
						}
					}
					dragStore.dispose();
				};

				dragStore.add(addDisposableListener(win, EventType.POINTER_MOVE, ev => {
					if (!dragging) {
						if (Math.abs(ev.clientY - startY) < 5) { return; }
						fromIndex = rows.findIndex(r => r.page === page);
						if (fromIndex < 0) { return; }
						baseRects = rows.map(r => r.li.getBoundingClientRect());
						rowHeight = baseRects[fromIndex].height || 26;
						minDy = baseRects[0].top - baseRects[fromIndex].top;
						maxDy = baseRects[rows.length - 1].bottom - baseRects[fromIndex].bottom;
						targetSlot = fromIndex;
						dragging = true;
						menuRoot.classList.add('is-dragging-page');
						li.classList.add('ade-page-dragging');
					}
					ev.preventDefault();
					const clampedDy = Math.max(minDy, Math.min(maxDy, ev.clientY - startY));
					li.style.transform = `translateY(${clampedDy}px) scale(1.015)`;

					const dragCenterY = baseRects[fromIndex].top + rowHeight / 2 + clampedDy;
					let nextSlot = fromIndex;
					if (clampedDy < 0) {
						for (let i = fromIndex - 1; i >= 0; i--) {
							if (dragCenterY < baseRects[i].top + baseRects[i].height / 2) {
								nextSlot = i;
							}
						}
					} else if (clampedDy > 0) {
						for (let i = fromIndex + 1; i < rows.length; i++) {
							if (dragCenterY > baseRects[i].top + baseRects[i].height / 2) {
								nextSlot = i;
							}
						}
					}
					targetSlot = nextSlot;

					for (let i = 0; i < rows.length; i++) {
						if (i === fromIndex) { continue; }
						if (targetSlot < fromIndex && i >= targetSlot && i < fromIndex) {
							rows[i].li.style.transform = `translateY(${rowHeight}px)`;
						} else if (targetSlot > fromIndex && i > fromIndex && i <= targetSlot) {
							rows[i].li.style.transform = `translateY(${-rowHeight}px)`;
						} else {
							rows[i].li.style.transform = '';
						}
					}
				}));
				dragStore.add(addDisposableListener(win, EventType.POINTER_UP, () => stopDrag(true)));
				dragStore.add(addDisposableListener(win, 'pointercancel', () => stopDrag(false)));
				dragStore.add(addDisposableListener(win, EventType.KEY_DOWN, ev => {
					if (ev.key === 'Escape' && dragging) {
						EventHelper.stop(ev, true);
						stopDrag(false);
					}
				}, true));
			}));
		}
		store.add({ dispose: clearDropMarks });
	}

	private menu(anchor: HTMLElement): void {
		this.closeRenamePopover();
		const page = this.current;
		const snapshot = [...this.pages];
		const others = snapshot.filter(p => p !== page);
		const currentTabs = this.listedTabs(page);
		const index = snapshot.indexOf(page);
		const group = this.part.activeGroup;
		const store = new DisposableStore();
		const context = { groupId: group.id };
		const editor = group.createEditorActions(store, MenuId.EditorTitle, { useEditorTitleMenu: true }).actions;
		const layout = group.createEditorActions(store, MenuId.EditorTitleLayout).actions;
		const empty = group.isEmpty ? this.menuService.getMenuActions(MenuId.EmptyEditorGroupContext, group.scopedContextKeyService, { arg: context }).map(([, actions]) => actions) : [];
		const submenuReorderActions = new Map<Page, { up: IAction; down: IAction; top: IAction; bottom: IAction }>();
		let footerReorderActions: { page: Page; up: IAction; down: IAction; top: IAction } | undefined;
		this.menus.showContextMenu({
			getAnchor: () => anchor,
			getMenuClassName: () => 'ade-pages-menu',
			anchorAlignment: AnchorAlignment.RIGHT,
			getActionsContext: () => context,
			onHide: () => store.dispose(),
			getActions: () => {
				const pageItems = snapshot.map((p, pIdx) => {
					const reorderItems: IAction[] = [];
					if (snapshot.length > 1) {
						const up = toAction({ id: 'page.sub.up', label: adeBi('Move up', '上移'), enabled: pIdx > 0, run: () => this.movePageToIndex(p, Math.max(0, this.pages.indexOf(p) - 1)) });
						const down = toAction({ id: 'page.sub.down', label: adeBi('Move down', '下移'), enabled: pIdx < snapshot.length - 1, run: () => this.movePageToIndex(p, Math.min(this.pages.length - 1, this.pages.indexOf(p) + 1)) });
						const top = toAction({ id: 'page.sub.top', label: adeBi('Move to top', '移到顶部'), enabled: pIdx > 0, run: () => this.movePageToIndex(p, 0) });
						const bottom = toAction({ id: 'page.sub.bottom', label: adeBi('Move to bottom', '移到底部'), enabled: pIdx < snapshot.length - 1, run: () => this.movePageToIndex(p, this.pages.length - 1) });
						submenuReorderActions.set(p, { up, down, top, bottom });
						reorderItems.push(up, down, top, bottom, new Separator());
					}
					return new MenuActionWithSubmenu(toAction({
						id: 'page.switch.' + p.active, label: p.name + '  ·  ' + this.listedTabs(p).length,
						checked: page === p, run: () => this.select(p),
					}), [
						...reorderItems,
						toAction({ id: 'page.rename', label: adeBi('Rename page…', '重命名页面…'), run: () => this.promptName(p) }),
						toAction({ id: 'page.delete', label: adeBi('Close page · Keep sessions', '关闭页面（保留会话）'), enabled: snapshot.length > 1, run: () => this.confirmClose(p) }),
					]);
				});
				const footerPageActions: IAction[] = [];
				if (others.length) {
					const up = toAction({ id: 'page.up', label: adeBi('Move page up', '页面上移'), enabled: index > 0, run: () => this.movePageToIndex(page, Math.max(0, this.pages.indexOf(page) - 1)) });
					const down = toAction({ id: 'page.down', label: adeBi('Move page down', '页面下移'), enabled: index < snapshot.length - 1, run: () => this.movePageToIndex(page, Math.min(this.pages.length - 1, this.pages.indexOf(page) + 1)) });
					const top = toAction({ id: 'page.top', label: adeBi('Move page to top', '页面移到顶部'), enabled: index > 0, run: () => this.movePageToIndex(page, 0) });
					footerReorderActions = { page, up, down, top };
					footerPageActions.push(
						up, down, top,
						toAction({ id: 'page.close', label: adeBi('Close page · Keep sessions', '关闭页面（保留会话）'), run: () => this.confirmClose(page) }),
					);
				}
				return Separator.join([
					...pageItems,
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
					...footerPageActions,
				], editor.primary, layout.primary, editor.secondary, layout.secondary, ...empty);
			},
		});
		this.attachPageMenuReorder(anchor, store, snapshot, submenuReorderActions, footerReorderActions);
	}

	private render(): void {
		const group = this.part.activeGroup;
		const children = Array.from(group.element.children);
		const toolbar = group.isEmpty
			? children.find(el => el.classList.contains('editor-group-container-toolbar'))
			: findElementByClass(children.find(el => el.classList.contains('title')), 'editor-toolbars');
		if (!toolbar) { return; }
		if (this.button.parentElement !== toolbar) { toolbar.prepend(this.button); }
		const hiddenInterrupted = this.pages.reduce((sum, p) => sum + (p !== this.current ? this.pageInterruptedCount(p) : 0), 0);
		this.button.classList.toggle('has-interrupted', hiddenInterrupted > 0);
		const baseLabel = adeBi('Pages and editor actions', '主页面和编辑器操作') + ' · ' + this.current.name;
		const label = hiddenInterrupted > 0
			? `${baseLabel} · ${adeBi(`${hiddenInterrupted} interrupted session(s) on other pages`, `其他页面有 ${hiddenInterrupted} 个中断会话`)}`
			: baseLabel;
		this.button.title = label;
		this.button.setAttribute('aria-label', label);
	}
}
