/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { comparePaths } from '../../../../base/common/comparers.js';
import { Emitter, Event, IValueWithChangeEvent, ValueWithChangeEvent } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { transaction } from '../../../../base/common/observable.js';
import { basename, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ContextKeyExpr, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import {
	AEXUS_SSH_GIT_HEAD_SCHEME,
	AEXUS_SSH_SCHEME,
	IAdeCloudHostBackendService,
	IAdeRemoteScmStatusEntry,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { MultiDiffEditor } from '../../multiDiffEditor/browser/multiDiffEditor.js';
import {
	IMultiDiffSourceResolver,
	IMultiDiffSourceResolverService,
	IResolvedMultiDiffSource,
	MultiDiffEditorItem,
} from '../../multiDiffEditor/browser/multiDiffSourceResolverService.js';
import { ISCMRepository, ISCMResource, ISCMService } from '../../scm/common/scm.js';
import { IAdeEditorService, IAdeProjectsService } from '../common/ade.js';
import {
	AdeDiffReviewBasketContribution,
	AdeDiffReviewBasketService,
	IAdeDiffReviewBasketService,
	registerAdeDiffReviewBasketActions,
} from './adeDiffReviewBasket.js';

export const ADE_PROJECT_MULTI_DIFF_SCHEME = 'ade-project-multi-diff';
export const ADE_OPEN_PROJECT_MULTI_DIFF_COMMAND_ID = 'aexus.ade.openProjectMultiDiff';
export const ADE_MARK_MULTI_DIFF_REVIEWED_COMMAND_ID = 'aexus.ade.multiDiffMarkReviewed';
export const ADE_TOGGLE_MULTI_DIFF_REVIEW_LOCK_COMMAND_ID = 'aexus.ade.toggleMultiDiffReviewLock';

export const AdeMultiDiffReviewLockContextKey = new RawContextKey<boolean>('adeMultiDiffReviewLock', false);

export type AdeMultiDiffScope = 'all' | 'staged' | 'working';

export interface IAdeProjectMultiDiffQuery {
	readonly projectUri: URI;
	readonly scope: AdeMultiDiffScope;
}

export function buildRemoteGitHeadUri(projectUri: URI, relativePath: string): URI {
	const cleanRel = relativePath.replace(/^\/+/, '');
	const headQuery = new URLSearchParams({
		root: projectUri.path || '/',
		rel: cleanRel,
	}).toString();
	return URI.from({
		scheme: AEXUS_SSH_GIT_HEAD_SCHEME,
		authority: projectUri.authority,
		path: `/${cleanRel}`,
		query: headQuery,
	});
}

export function pairRemoteGitEntryToMultiDiffItem(projectUri: URI, entry: IAdeRemoteScmStatusEntry): MultiDiffEditorItem {
	const modifiedUri = joinPath(projectUri, entry.relativePath);
	const headUri = buildRemoteGitHeadUri(projectUri, entry.relativePath);
	if (entry.status === 'A' || entry.status === 'U') {
		return new MultiDiffEditorItem(undefined, modifiedUri, modifiedUri, basename(modifiedUri));
	}
	if (entry.status === 'D') {
		return new MultiDiffEditorItem(headUri, undefined, headUri, `${basename(modifiedUri)} (Deleted)`);
	}
	return new MultiDiffEditorItem(headUri, modifiedUri, modifiedUri, basename(modifiedUri));
}

export function buildAdeProjectMultiDiffUri(projectUri: URI, scope: AdeMultiDiffScope = 'all'): URI {
	return URI.from({
		scheme: ADE_PROJECT_MULTI_DIFF_SCHEME,
		authority: projectUri.authority || 'local',
		path: projectUri.path || '/',
		query: JSON.stringify({
			projectUri: projectUri.toString(),
			scope,
		}),
	});
}

export function parseAdeProjectMultiDiffUri(uri: URI): IAdeProjectMultiDiffQuery | undefined {
	if (uri.scheme !== ADE_PROJECT_MULTI_DIFF_SCHEME) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(uri.query) as { readonly projectUri?: unknown; readonly scope?: unknown };
		if (!parsed || typeof parsed.projectUri !== 'string') {
			return undefined;
		}
		const scope: AdeMultiDiffScope = parsed.scope === 'staged' || parsed.scope === 'working' ? parsed.scope : 'all';
		return {
			projectUri: URI.parse(parsed.projectUri),
			scope,
		};
	} catch {
		return undefined;
	}
}

function matchesScope(groupId: string, scope: AdeMultiDiffScope): boolean {
	if (scope === 'all') {
		return true;
	}
	const low = groupId.toLowerCase();
	const isStaged = low === 'index' || low === 'staged';
	return scope === 'staged' ? isStaged : !isStaged;
}

function findMatchingRepository(scmService: ISCMService, uriIdentityService: IUriIdentityService, projectUri: URI): ISCMRepository | undefined {
	let best: ISCMRepository | undefined;
	let bestLength = -1;
	for (const repo of scmService.repositories) {
		const rootUri = repo.provider.rootUri;
		if (rootUri && uriIdentityService.extUri.isEqualOrParent(projectUri, rootUri)) {
			if (rootUri.path.length > bestLength) {
				best = repo;
				bestLength = rootUri.path.length;
			}
		}
	}
	return best;
}

class MutableMultiDiffResources extends Disposable implements IValueWithChangeEvent<readonly MultiDiffEditorItem[]> {
	private readonly _activeSubscription = this._register(new DisposableStore());
	private readonly _onDidChange: Emitter<void>;
	readonly onDidChange: Event<void>;
	private _value: readonly MultiDiffEditorItem[];

	constructor(
		initial: readonly MultiDiffEditorItem[],
		private readonly subscribe?: (update: (next: readonly MultiDiffEditorItem[]) => void) => IDisposable,
	) {
		super();
		this._value = initial;
		this._onDidChange = this._register(new Emitter<void>({
			onWillAddFirstListener: () => {
				if (this.subscribe) {
					this._activeSubscription.add(this.subscribe(next => this.setValue(next)));
				}
			},
			onDidRemoveLastListener: () => {
				this._activeSubscription.clear();
			},
		}));
		this.onDidChange = this._onDidChange.event;
	}

	get value(): readonly MultiDiffEditorItem[] {
		return this._value;
	}

	setValue(next: readonly MultiDiffEditorItem[]): void {
		if (this._store.isDisposed) {
			return;
		}
		this._value = next;
		this._onDidChange.fire();
	}
}

export class AdeProjectMultiDiffSourceResolver implements IMultiDiffSourceResolver {
	private readonly cloudHosts: IAdeCloudHostBackendService | undefined;

	constructor(
		@ISCMService private readonly scmService: ISCMService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
		@IFileService private readonly fileService: IFileService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		this.cloudHosts = instantiationService.invokeFunction(accessor => {
			try { return accessor.get(IAdeCloudHostBackendService); } catch { return undefined; }
		});
	}

	canHandleUri(uri: URI): boolean {
		return parseAdeProjectMultiDiffUri(uri) !== undefined;
	}

	async resolveDiffSource(uri: URI): Promise<IResolvedMultiDiffSource> {
		const parsed = parseAdeProjectMultiDiffUri(uri)!;
		const { projectUri, scope } = parsed;

		if (projectUri.scheme === AEXUS_SSH_SCHEME) {
			return this.resolveRemoteDiffSource(projectUri, scope);
		}
		return this.resolveLocalDiffSource(projectUri, scope);
	}

	private async resolveRemoteDiffSource(projectUri: URI, scope: AdeMultiDiffScope): Promise<IResolvedMultiDiffSource> {
		const loadRemoteItems = async (): Promise<MultiDiffEditorItem[]> => {
			if (!this.cloudHosts) {
				return [];
			}
			let entries: readonly IAdeRemoteScmStatusEntry[] = [];
			try {
				entries = await this.cloudHosts.remoteGitStatus(projectUri.authority, projectUri.path || '/');
			} catch {
				entries = [];
			}
			const filtered = entries.filter(e => {
				if (scope === 'staged') {
					return e.staged;
				}
				if (scope === 'working') {
					return !e.staged;
				}
				return true;
			});
			// Deduplicate by relativePath when scope === 'all' (preferring working tree view)
			const byPath = new Map<string, IAdeRemoteScmStatusEntry>();
			for (const entry of filtered) {
				if (!byPath.has(entry.relativePath) || !entry.staged) {
					byPath.set(entry.relativePath, entry);
				}
			}
			return [...byPath.values()]
				.sort((a, b) => comparePaths(a.relativePath, b.relativePath))
				.map(entry => pairRemoteGitEntryToMultiDiffItem(projectUri, entry));
		};

		const initial = await loadRemoteItems();
		const resources = new MutableMultiDiffResources(initial, update => {
			let seq = 0;
			let disposed = false;
			const listener = this.fileService.onDidFilesChange(e => {
				if (e.affects(projectUri)) {
					const runSeq = ++seq;
					void loadRemoteItems().then(items => {
						if (!disposed && runSeq === seq) {
							update(items);
						}
					});
				}
			});
			return {
				dispose: () => {
					disposed = true;
					listener.dispose();
				},
			};
		});

		return {
			resources,
			label: ValueWithChangeEvent.const(`${basename(projectUri)} (${projectUri.authority})`),
			contextKeys: {
				adeMultiDiffScheme: AEXUS_SSH_SCHEME,
				adeMultiDiffScope: scope,
			},
		};
	}

	private async resolveLocalDiffSource(projectUri: URI, scope: AdeMultiDiffScope): Promise<IResolvedMultiDiffSource> {
		const buildLocalItems = async (repo: ISCMRepository | undefined): Promise<MultiDiffEditorItem[]> => {
			if (!repo) {
				return [];
			}
			const collected: ISCMResource[] = [];
			const seen = new Set<string>();
			for (const group of repo.provider.groups) {
				if (!matchesScope(group.id, scope)) {
					continue;
				}
				for (const resource of group.resources) {
					if (!this.uriIdentityService.extUri.isEqualOrParent(resource.sourceUri, projectUri)) {
						continue;
					}
					const key = resource.sourceUri.toString();
					if (seen.has(key)) {
						continue;
					}
					seen.add(key);
					collected.push(resource);
				}
			}
			collected.sort((a, b) => comparePaths(a.sourceUri.fsPath, b.sourceUri.fsPath));
			const items: MultiDiffEditorItem[] = [];
			for (const res of collected) {
				let orig = res.multiDiffEditorOriginalUri;
				let mod = res.multiDiffEditorModifiedUri;
				if (!orig && !mod) {
					orig = (await res.resourceGroup.provider.getOriginalResource(res.sourceUri)) ?? undefined;
					mod = res.decorations.strikeThrough ? undefined : res.sourceUri;
				}
				if (orig || mod) {
					items.push(new MultiDiffEditorItem(orig, mod, res.sourceUri, basename(res.sourceUri)));
				}
			}
			return items;
		};

		const repo = findMatchingRepository(this.scmService, this.uriIdentityService, projectUri);
		const initial = await buildLocalItems(repo);
		const resources = new MutableMultiDiffResources(initial, repo ? (update => {
			let seq = 0;
			let disposed = false;
			const store = new DisposableStore();
			const triggerRefresh = () => {
				const runSeq = ++seq;
				void buildLocalItems(repo).then(items => {
					if (!disposed && runSeq === seq) {
						update(items);
					}
				});
			};
			store.add(repo.provider.onDidChangeResources(triggerRefresh));
			store.add(repo.provider.onDidChangeResourceGroups(triggerRefresh));
			return {
				dispose: () => {
					disposed = true;
					store.dispose();
				},
			};
		}) : undefined);

		return {
			resources,
			label: ValueWithChangeEvent.const(basename(projectUri)),
			contextKeys: {
				adeMultiDiffScheme: projectUri.scheme,
				adeMultiDiffScope: scope,
			},
		};
	}
}

export interface IAdeMultiDiffReviewProgress {
	readonly reviewed: number;
	readonly total: number;
}

/**
 * Tracks Viewed ✓ state for Multi-Diff items and handles auto-collapse on mark-reviewed.
 */
export class AdeMultiDiffReviewTracker extends Disposable {
	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private readonly reviewedKeys = new Set<string>();

	isReviewed(itemKey: string): boolean {
		return this.reviewedKeys.has(itemKey);
	}

	markReviewed(itemKey: string, reviewed = true): boolean {
		const had = this.reviewedKeys.has(itemKey);
		if (reviewed) {
			this.reviewedKeys.add(itemKey);
		} else {
			this.reviewedKeys.delete(itemKey);
		}
		if (had !== reviewed) {
			this._onDidChange.fire();
		}
		return reviewed;
	}

	toggleReviewed(itemKey: string): boolean {
		const next = !this.reviewedKeys.has(itemKey);
		return this.markReviewed(itemKey, next);
	}

	getProgress(itemKeys: readonly string[]): IAdeMultiDiffReviewProgress {
		let reviewed = 0;
		for (const key of itemKeys) {
			if (this.reviewedKeys.has(key)) {
				reviewed++;
			}
		}
		return { reviewed, total: itemKeys.length };
	}

	reset(): void {
		if (this.reviewedKeys.size === 0) {
			return;
		}
		this.reviewedKeys.clear();
		this._onDidChange.fire();
	}

	/**
	 * Marks the active diff item in a MultiDiffEditor as Viewed ✓, auto-collapses it,
	 * and advances to the next change.
	 */
	toggleActiveItemReviewed(editor: MultiDiffEditor): { readonly reviewed: boolean; readonly progress: IAdeMultiDiffReviewProgress } | undefined {
		const vm = editor.viewModel;
		if (!vm) {
			return undefined;
		}
		const items = vm.items.get();
		if (items.length === 0) {
			return undefined;
		}
		const activeItem = vm.activeDiffItem.get() ?? items[0];
		const key = activeItem.modifiedUri?.toString() ?? activeItem.originalUri?.toString();
		if (!key) {
			return undefined;
		}
		const nowReviewed = this.toggleReviewed(key);
		transaction(tx => {
			activeItem.collapsed.set(nowReviewed, tx);
		});
		if (nowReviewed) {
			editor.goToNextChange();
		}
		const keys = items.map(i => i.modifiedUri?.toString() ?? i.originalUri?.toString() ?? '').filter(Boolean);
		return {
			reviewed: nowReviewed,
			progress: this.getProgress(keys),
		};
	}
}

export const sharedMultiDiffReviewTracker = new AdeMultiDiffReviewTracker();

export async function openAdeProjectMultiDiff(
	editorService: IEditorService,
	projectUri: URI,
	projectName: string,
	scope: AdeMultiDiffScope = 'all',
): Promise<void> {
	const multiDiffSource = buildAdeProjectMultiDiffUri(projectUri, scope);
	const scopeLabel = scope === 'staged'
		? localize('adeMultiDiffStagedLabel', "Staged Changes")
		: scope === 'working'
			? localize('adeMultiDiffWorkingLabel', "Working Changes")
			: localize('adeMultiDiffAllLabel', "All Changes");
	await editorService.openEditor({
		label: `${projectName} — ${scopeLabel}`,
		multiDiffSource,
	});
}

export class AdeProjectMultiDiffContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeProjectMultiDiff';

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
		@IMultiDiffSourceResolverService multiDiffSourceResolverService: IMultiDiffSourceResolverService,
	) {
		super();
		this._register(multiDiffSourceResolverService.registerResolver(
			instantiationService.createInstance(AdeProjectMultiDiffSourceResolver),
		));
	}
}

const REVIEW_LOCK_SINGLE_KEY_WHEN = ContextKeyExpr.and(
	AdeMultiDiffReviewLockContextKey,
	ContextKeyExpr.equals('activeEditor', MultiDiffEditor.ID),
	EditorContextKeys.editorTextFocus,
	EditorContextKeys.readOnly,
	ContextKeyExpr.not('commentEditorFocused'),
	ContextKeyExpr.not('commentFocused'),
	ContextKeyExpr.not('findInputFocussed'),
	ContextKeyExpr.not('suggestWidgetVisible'),
);

let multiDiffActionsRegistered = false;

export function registerAdeMultiDiffActions(): void {
	if (multiDiffActionsRegistered) {
		return;
	}
	multiDiffActionsRegistered = true;

	registerAction2(class OpenProjectMultiDiffAction extends Action2 {
		constructor() {
			super({
				id: ADE_OPEN_PROJECT_MULTI_DIFF_COMMAND_ID,
				title: localize2('adeOpenProjectMultiDiff', "Aexus: Open Project Multi-Diff Review"),
				icon: Codicon.diffMultiple,
				f1: true,
				keybinding: {
					weight: KeybindingWeight.WorkbenchContrib,
					primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyMod.Alt | KeyCode.KeyD,
				},
			});
		}

		async run(accessor: ServicesAccessor, projectUriArg?: URI, scope: AdeMultiDiffScope = 'all'): Promise<void> {
			const editorService = accessor.get(IEditorService);
			const notificationService = accessor.get(INotificationService);
			let adeProjects: IAdeProjectsService | undefined;
			let adeEditors: IAdeEditorService | undefined;
			try { adeProjects = accessor.get(IAdeProjectsService); } catch { adeProjects = undefined; }
			try { adeEditors = accessor.get(IAdeEditorService); } catch { adeEditors = undefined; }

			const targetUri = projectUriArg
				?? adeEditors?.getActiveFolderUri?.()
				?? adeProjects?.selectedProject?.uri;
			if (!targetUri) {
				notificationService.info(localize('adeMultiDiffNoProject', "Select a project to open Multi-Diff Review."));
				return;
			}
			const name = adeProjects?.getProjectName(targetUri) ?? basename(targetUri);
			await openAdeProjectMultiDiff(editorService, targetUri, name, scope);
		}
	});

	registerAction2(class ToggleMultiDiffReviewLockAction extends Action2 {
		constructor() {
			super({
				id: ADE_TOGGLE_MULTI_DIFF_REVIEW_LOCK_COMMAND_ID,
				title: localize2('adeToggleMultiDiffReviewLock', "Aexus: Toggle Multi-Diff Review Lock (J/K/V)"),
				icon: Codicon.lock,
				toggled: AdeMultiDiffReviewLockContextKey,
				f1: true,
				menu: {
					id: MenuId.EditorTitle,
					when: ContextKeyExpr.equals('activeEditor', MultiDiffEditor.ID),
					group: 'navigation',
					order: 5,
				},
			});
		}

		run(accessor: ServicesAccessor): void {
			const contextKeyService = accessor.get(IContextKeyService);
			const notificationService = accessor.get(INotificationService);
			const key = AdeMultiDiffReviewLockContextKey.bindTo(contextKeyService);
			const next = !key.get();
			key.set(next);
			notificationService.status(
				next
					? `$(lock) ${localize('adeReviewLockOn', "Multi-Diff Review Lock ON (J/K navigate, V mark viewed)")}`
					: `$(unlock) ${localize('adeReviewLockOff', "Multi-Diff Review Lock OFF")}`,
				{ hideAfter: 2400 },
			);
		}
	});

	registerAction2(class MarkMultiDiffItemReviewedAction extends Action2 {
		constructor() {
			super({
				id: ADE_MARK_MULTI_DIFF_REVIEWED_COMMAND_ID,
				title: localize2('adeMarkMultiDiffReviewed', "Aexus: Mark Diff File Viewed & Collapse"),
				icon: Codicon.check,
				f1: true,
				precondition: ContextKeyExpr.equals('activeEditor', MultiDiffEditor.ID),
				menu: {
					id: MenuId.EditorTitle,
					when: ContextKeyExpr.equals('activeEditor', MultiDiffEditor.ID),
					group: 'navigation',
					order: 4,
				},
				keybinding: [
					{
						weight: KeybindingWeight.WorkbenchContrib,
						primary: KeyMod.Alt | KeyMod.Shift | KeyCode.KeyV,
						when: ContextKeyExpr.equals('activeEditor', MultiDiffEditor.ID),
					},
					{
						weight: KeybindingWeight.EditorContrib + 5,
						primary: KeyCode.KeyV,
						when: REVIEW_LOCK_SINGLE_KEY_WHEN,
					},
				],
			});
		}

		run(accessor: ServicesAccessor): void {
			const editorService = accessor.get(IEditorService);
			const notificationService = accessor.get(INotificationService);
			const activePane = editorService.activeEditorPane;
			if (!(activePane instanceof MultiDiffEditor)) {
				return;
			}
			const outcome = sharedMultiDiffReviewTracker.toggleActiveItemReviewed(activePane);
			if (!outcome) {
				return;
			}
			const { reviewed, progress } = outcome;
			notificationService.status(
				reviewed
					? `$(check) ${localize('adeDiffMarkedViewed', "Viewed ✓ ({0}/{1} files)", progress.reviewed, progress.total)}`
					: `$(circle-outline) ${localize('adeDiffUnmarkedViewed', "Marked unviewed ({0}/{1} files)", progress.reviewed, progress.total)}`,
				{ hideAfter: 2200 },
			);
		}
	});

	registerAction2(class ReviewLockNextChangeAction extends Action2 {
		constructor() {
			super({
				id: 'aexus.ade.multiDiffReviewLockNext',
				title: localize2('adeReviewLockNext', "Aexus: Review Lock Next Change"),
				f1: false,
				keybinding: {
					weight: KeybindingWeight.EditorContrib + 5,
					primary: KeyCode.KeyJ,
					when: REVIEW_LOCK_SINGLE_KEY_WHEN,
				},
			});
		}

		run(accessor: ServicesAccessor): void {
			const pane = accessor.get(IEditorService).activeEditorPane;
			if (pane instanceof MultiDiffEditor) {
				pane.goToNextChange();
			}
		}
	});

	registerAction2(class ReviewLockPrevChangeAction extends Action2 {
		constructor() {
			super({
				id: 'aexus.ade.multiDiffReviewLockPrev',
				title: localize2('adeReviewLockPrev', "Aexus: Review Lock Previous Change"),
				f1: false,
				keybinding: {
					weight: KeybindingWeight.EditorContrib + 5,
					primary: KeyCode.KeyK,
					when: REVIEW_LOCK_SINGLE_KEY_WHEN,
				},
			});
		}

		run(accessor: ServicesAccessor): void {
			const pane = accessor.get(IEditorService).activeEditorPane;
			if (pane instanceof MultiDiffEditor) {
				pane.goToPreviousChange();
			}
		}
	});
}

let inspectorMultiDiffContributionsRegistered = false;

/**
 * Clean 1-line registration helper for `ade.contribution.ts` to wire:
 * - `AdeProjectMultiDiffSourceResolver` (Unified Local + `aexus-ssh://` Multi-Diff + Review Lock)
 * - `IAdeDiffReviewBasketService` + `AdeDiffReviewBasketContribution` (Cross-File Review Basket)
 */
export function registerAdeInspectorMultiDiffContributions(): void {
	if (inspectorMultiDiffContributionsRegistered) {
		return;
	}
	inspectorMultiDiffContributionsRegistered = true;

	registerSingleton(IAdeDiffReviewBasketService, AdeDiffReviewBasketService, InstantiationType.Delayed);
	registerWorkbenchContribution2(AdeProjectMultiDiffContribution.ID, AdeProjectMultiDiffContribution, WorkbenchPhase.AfterRestored);
	registerWorkbenchContribution2(AdeDiffReviewBasketContribution.ID, AdeDiffReviewBasketContribution, WorkbenchPhase.AfterRestored);
	registerAdeMultiDiffActions();
	registerAdeDiffReviewBasketActions();
}
