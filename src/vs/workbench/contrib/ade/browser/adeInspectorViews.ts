/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { asCSSUrl } from '../../../../base/browser/cssValue.js';
import { $, addDisposableListener, append, clearNode, EventHelper, EventType } from '../../../../base/browser/dom.js';
import { createStyleSheet } from '../../../../base/browser/domStylesheets.js';
import { IDragAndDropData } from '../../../../base/browser/dnd.js';
import { ElementsDragAndDropData } from '../../../../base/browser/ui/list/listView.js';
import { CountBadge } from '../../../../base/browser/ui/countBadge/countBadge.js';
import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { RenderIndentGuides } from '../../../../base/browser/ui/tree/abstractTree.js';
import { ITreeDragAndDrop, ITreeDragOverReaction, ITreeNode, ITreeRenderer, TreeDragOverReactions } from '../../../../base/browser/ui/tree/tree.js';
import { Separator, toAction } from '../../../../base/common/actions.js';
import { Sequencer } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { FuzzyScore } from '../../../../base/common/filters.js';
import { Disposable, DisposableMap, DisposableStore } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { basename, dirname, joinPath, relativePath } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { RedoCommand, UndoCommand } from '../../../../editor/browser/editorExtensions.js';
import { localize } from '../../../../nls.js';
import {
	AEXUS_SSH_GIT_HEAD_SCHEME,
	AEXUS_SSH_SCHEME,
	formatProjectDisplayPath,
	IAdeCloudHostBackendService,
	IAdeRemoteScmStatusEntry,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { FileKind, IFileService } from '../../../../platform/files/common/files.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { WorkbenchAsyncDataTree } from '../../../../platform/list/browser/listService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { defaultCountBadgeStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { fillEditorsDragData } from '../../../browser/dnd.js';
import { createFileIconThemableTreeContainerScope, IResourceLabel, ResourceLabels } from '../../../browser/labels.js';
import { API_OPEN_DIFF_EDITOR_COMMAND_ID, API_OPEN_EDITOR_COMMAND_ID } from '../../../browser/parts/editor/editorCommands.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IDecorationData, IDecorationsProvider, IDecorationsService } from '../../../services/decorations/common/decorations.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import { ISCMRepository, ISCMResource, ISCMResourceGroup, ISCMService } from '../../scm/common/scm.js';
import { ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID, ADE_FILES_VIEW_ID, IAdeEditorService, IAdeProject, IAdeProjectsService } from '../common/ade.js';
import { AdeFileActions } from './adeFileActions.js';
import { openAdeProjectMultiDiff } from './adeProjectMultiDiffSourceResolver.js';

function resolveInspectorActiveProject(
	adeEditors: IAdeEditorService,
	adeProjects: IAdeProjectsService,
	projectNavigation: IProjectNavigationService,
): IAdeProject | undefined {
	const activeFolderUri = adeEditors.getActiveFolderUri?.();
	if (activeFolderUri) {
		return {
			uri: activeFolderUri,
			name: adeProjects.getProjectName(activeFolderUri),
		};
	}
	const selectedAde = adeProjects.selectedProject;
	if (selectedAde) {
		return { uri: selectedAde.uri, name: selectedAde.name };
	}
	const fallback = projectNavigation.focusedProject ?? projectNavigation.selectedProject;
	return fallback ? { uri: fallback.uri, name: fallback.name } : undefined;
}

export function findProjectScmRepository(scmService: ISCMService, uriIdentityService: IUriIdentityService, projectUri: URI): ISCMRepository | undefined {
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

export async function openScmResourceInAde(adeEditors: IAdeEditorService, resource: ISCMResource, projectUri: URI, options?: IEditorOptions): Promise<void> {
	const command = resource.command;
	const args = command?.arguments;
	if ((command?.id === API_OPEN_DIFF_EDITOR_COMMAND_ID || command?.id === 'vscode.diff') && Array.isArray(args) && args.length >= 2 && args[0] && args[1]) {
		const original = URI.revive(args[0] as UriComponents);
		const modified = URI.revive(args[1] as UriComponents);
		const rawTitle = args[2];
		const titleCandidate = rawTitle && typeof rawTitle === 'object' ? (rawTitle as { readonly label?: unknown }).label : undefined;
		const label = typeof rawTitle === 'string'
			? rawTitle
			: (typeof titleCandidate === 'string' ? titleCandidate : undefined);
		await adeEditors.openDiff(original, modified, label, projectUri, options);
		return;
	}
	if ((command?.id === API_OPEN_EDITOR_COMMAND_ID || command?.id === 'vscode.open') && Array.isArray(args) && args[0]) {
		const target = URI.revive(args[0] as UriComponents);
		await adeEditors.openFile(target, projectUri, options);
		return;
	}
	if (resource.multiDiffEditorOriginalUri && resource.multiDiffEditorModifiedUri) {
		await adeEditors.openDiff(resource.multiDiffEditorOriginalUri, resource.multiDiffEditorModifiedUri, undefined, projectUri, options);
		return;
	}
	const original = await resource.resourceGroup.provider.getOriginalResource(resource.sourceUri);
	if (original && !resource.decorations.strikeThrough) {
		await adeEditors.openDiff(original, resource.sourceUri, localize('adeWorkingTreeDiff', "{0} (Working Tree)", basename(resource.sourceUri)), projectUri, options);
		return;
	}
	if (original && resource.decorations.strikeThrough) {
		await adeEditors.openFile(original, projectUri, options);
		return;
	}
	await adeEditors.openFile(resource.sourceUri, projectUri, options);
}

/** Git status letter shown as a decoration pill on each changed file. */
export type AdeChangeLetter = 'A' | 'M' | 'D' | 'R' | 'U' | 'C';

const ADE_CHANGE_LETTER_PATTERNS: readonly [RegExp, AdeChangeLetter][] = [
	[/conflict/i, 'C'],
	[/untracked/i, 'U'],
	[/renamed|copied/i, 'R'],
	[/deleted/i, 'D'],
	[/added/i, 'A'],
	[/modified|changed/i, 'M'],
];

/** Derives the status letter for a local SCM resource from its decorations (tooltip first, then strike-through). */
export function resolveAdeChangeLetter(resource: Pick<ISCMResource, 'decorations'>): AdeChangeLetter {
	const tooltip = resource.decorations.tooltip ?? '';
	for (const [pattern, letter] of ADE_CHANGE_LETTER_PATTERNS) {
		if (pattern.test(tooltip)) {
			return letter;
		}
	}
	return resource.decorations.strikeThrough ? 'D' : 'M';
}

function normalizeRemoteLetter(status: IAdeRemoteScmStatusEntry['status']): AdeChangeLetter {
	switch (status) {
		case 'A':
		case 'D':
		case 'R':
		case 'U':
			return status;
		default:
			return 'M';
	}
}

export interface IAdeChangesSummary {
	readonly total: number;
	readonly added: number;
	readonly modified: number;
	readonly deleted: number;
}

/** Summarizes change letters into `N files · A · M · D` counts (untracked counts as added, renamed/conflicted as modified). */
export function summarizeAdeChangeLetters(letters: Iterable<AdeChangeLetter>): IAdeChangesSummary {
	let total = 0, added = 0, modified = 0, deleted = 0;
	for (const letter of letters) {
		total++;
		if (letter === 'A' || letter === 'U') {
			added++;
		} else if (letter === 'D') {
			deleted++;
		} else {
			modified++;
		}
	}
	return { total, added, modified, deleted };
}

export const CONVENTIONAL_COMMIT_CHIPS = ['feat:', 'fix:', 'refactor:', 'chore:'] as const;

/**
 * Inserts or swaps a Conventional Commit prefix chip at the start of a commit message.
 */
export function applyConventionalCommitChip(current: string, chip: string): string {
	const trimmed = current.trimStart();
	const prefixPattern = /^(?:feat|fix|refactor|chore|docs|style|test|perf|ci|build|revert)(?:\([^)]*\))?:\s*/i;
	if (prefixPattern.test(trimmed)) {
		return trimmed.replace(prefixPattern, `${chip} `);
	}
	return trimmed.length > 0 ? `${chip} ${trimmed}` : `${chip} `;
}

export interface IAdeNumstat {
	readonly added: number;
	readonly removed: number;
}

export function formatAdeNumstat(stat: IAdeNumstat | undefined): string {
	if (!stat) {
		return '';
	}
	const added = Math.max(0, Math.floor(stat.added));
	const removed = Math.max(0, Math.floor(stat.removed));
	if (added === 0 && removed === 0) {
		return '';
	}
	const parts: string[] = [];
	if (added > 0) {
		parts.push(`+${added}`);
	}
	if (removed > 0) {
		parts.push(`-${removed}`);
	}
	return parts.join(' ');
}

export function isStagedScmGroupId(groupId: string): boolean {
	const low = groupId.toLowerCase();
	return low === 'index' || low === 'staged';
}

const REMOTE_GIT_DECORATION_COLORS: Readonly<Record<AdeChangeLetter, string>> = {
	A: 'gitDecoration.addedResourceForeground',
	U: 'gitDecoration.untrackedResourceForeground',
	M: 'gitDecoration.modifiedResourceForeground',
	D: 'gitDecoration.deletedResourceForeground',
	R: 'gitDecoration.renamedResourceForeground',
	C: 'gitDecoration.conflictingResourceForeground',
};

const REMOTE_GIT_LETTER_PRIORITY: Readonly<Record<AdeChangeLetter, number>> = {
	C: 6,
	D: 5,
	M: 4,
	R: 3,
	A: 2,
	U: 1,
};

function remoteDecorationKey(uri: URI): string {
	const cleanPath = (uri.path || '/').replace(/\/+$/, '') || '/';
	return `${uri.authority.toLowerCase()}:${cleanPath}`;
}

/**
 * Strictly scoped Git file decorations provider for remote `aexus-ssh://` resources.
 * Never interferes with local `file://` resources.
 */
export class AdeRemoteGitDecorationsProvider extends Disposable implements IDecorationsProvider {
	readonly label = localize('adeRemoteGitDecorationsLabel', "Aexus Remote Git");

	private readonly _onDidChange = this._register(new Emitter<readonly URI[]>());
	readonly onDidChange: Event<readonly URI[]> = this._onDidChange.event;

	private readonly fileStatusByKey = new Map<string, { readonly uri: URI; readonly letter: AdeChangeLetter }>();
	private readonly folderStatusByKey = new Map<string, { readonly uri: URI; readonly letter: AdeChangeLetter }>();
	private readonly projectKeys = new Map<string, Set<string>>();

	updateProjectStatus(projectUri: URI, entries: readonly IAdeRemoteScmStatusEntry[]): void {
		if (projectUri.scheme !== AEXUS_SSH_SCHEME) {
			return;
		}
		const projectId = remoteDecorationKey(projectUri);
		const changedUris: URI[] = [];

		// Clear previous entries owned by this project
		const prevKeys = this.projectKeys.get(projectId);
		if (prevKeys) {
			for (const k of prevKeys) {
				const prevFile = this.fileStatusByKey.get(k);
				if (prevFile) {
					changedUris.push(prevFile.uri);
					this.fileStatusByKey.delete(k);
				}
				const prevFolder = this.folderStatusByKey.get(k);
				if (prevFolder) {
					changedUris.push(prevFolder.uri);
					this.folderStatusByKey.delete(k);
				}
			}
		}

		const nextKeys = new Set<string>();
		const rootKey = remoteDecorationKey(projectUri);

		for (const entry of entries) {
			const letter = normalizeRemoteLetter(entry.status);
			const fileUri = joinPath(projectUri, entry.relativePath);
			const fileKey = remoteDecorationKey(fileUri);
			const existing = this.fileStatusByKey.get(fileKey);
			if (!existing || REMOTE_GIT_LETTER_PRIORITY[letter] > REMOTE_GIT_LETTER_PRIORITY[existing.letter]) {
				this.fileStatusByKey.set(fileKey, { uri: fileUri, letter });
			}
			nextKeys.add(fileKey);
			changedUris.push(fileUri);

			// Bubble modified indicator up to ancestor folders within the project
			let cursor = dirname(fileUri);
			let guard = 0;
			while (guard++ < 32) {
				const folderKey = remoteDecorationKey(cursor);
				const prevFolder = this.folderStatusByKey.get(folderKey);
				if (!prevFolder || REMOTE_GIT_LETTER_PRIORITY[letter] > REMOTE_GIT_LETTER_PRIORITY[prevFolder.letter]) {
					this.folderStatusByKey.set(folderKey, { uri: cursor, letter });
				}
				nextKeys.add(folderKey);
				changedUris.push(cursor);
				if (folderKey === rootKey) {
					break;
				}
				const parent = dirname(cursor);
				if (remoteDecorationKey(parent) === folderKey) {
					break;
				}
				cursor = parent;
			}
		}

		if (nextKeys.size > 0) {
			this.projectKeys.set(projectId, nextKeys);
		} else {
			this.projectKeys.delete(projectId);
		}

		if (changedUris.length > 0) {
			this._onDidChange.fire(changedUris);
		}
	}

	clearProject(projectUri: URI): void {
		this.updateProjectStatus(projectUri, []);
	}

	provideDecorations(uri: URI, _token?: CancellationToken): IDecorationData | undefined {
		if (uri.scheme !== AEXUS_SSH_SCHEME) {
			return undefined;
		}
		const key = remoteDecorationKey(uri);
		const fileEntry = this.fileStatusByKey.get(key);
		if (fileEntry) {
			return {
				letter: fileEntry.letter,
				color: REMOTE_GIT_DECORATION_COLORS[fileEntry.letter],
				tooltip: `Remote Git: ${fileEntry.letter}`,
				strikethrough: fileEntry.letter === 'D',
				bubble: true,
			};
		}
		const folderEntry = this.folderStatusByKey.get(key);
		if (folderEntry) {
			return {
				letter: '\u2022',
				color: REMOTE_GIT_DECORATION_COLORS[folderEntry.letter],
				tooltip: localize('adeRemoteFolderModifiedTooltip', "Contains remote Git changes"),
				bubble: false,
			};
		}
		return undefined;
	}
}

export const sharedRemoteGitDecorationsProvider = new AdeRemoteGitDecorationsProvider();

export class AdeRemoteGitDecorationsContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeRemoteGitDecorations';

	constructor(
		@IDecorationsService decorationsService: IDecorationsService,
	) {
		super();
		this._register(decorationsService.registerDecorationsProvider(sharedRemoteGitDecorationsProvider));
	}
}

let inspectorStylesInjected = false;
function ensureAdeInspectorExtraStyles(container: HTMLElement): void {
	if (inspectorStylesInjected) {
		return;
	}
	const ownerDoc = container.ownerDocument;
	if (!ownerDoc?.head) {
		return;
	}
	inspectorStylesInjected = true;
	const sheet = createStyleSheet(ownerDoc.head);
	sheet.textContent = `
.monaco-workbench .ade-scm-commit-box {
	display: flex;
	flex-direction: column;
	gap: 5px;
	padding: 6px 8px;
	border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border));
	background: var(--vscode-sideBar-background);
	box-sizing: border-box;
	flex-shrink: 0;
}
.monaco-workbench .ade-scm-commit-chips {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
}
.monaco-workbench .ade-scm-chip {
	appearance: none;
	border: 1px solid var(--vscode-button-secondaryBackground, rgba(128,128,128,0.3));
	background: var(--vscode-badge-background, rgba(128,128,128,0.16));
	color: var(--vscode-foreground);
	border-radius: 3px;
	padding: 1px 5px;
	font-size: 10px;
	line-height: 15px;
	cursor: pointer;
	font-family: var(--monaco-monospace-font);
}
.monaco-workbench .ade-scm-chip:hover {
	background: var(--vscode-list-hoverBackground);
}
.monaco-workbench .ade-scm-commit-input {
	width: 100%;
	min-height: 44px;
	max-height: 92px;
	resize: vertical;
	box-sizing: border-box;
	padding: 4px 6px;
	border-radius: 3px;
	border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.35));
	background: var(--vscode-input-background);
	color: var(--vscode-input-foreground);
	font-family: inherit;
	font-size: 12px;
	line-height: 16px;
}
.monaco-workbench .ade-scm-commit-input:focus {
	outline: 1px solid var(--vscode-focusBorder);
	outline-offset: -1px;
}
.monaco-workbench .ade-scm-commit-actions {
	display: flex;
	align-items: center;
	gap: 5px;
}
.monaco-workbench .ade-scm-commit-btn {
	flex: 1;
	appearance: none;
	border: none;
	border-radius: 3px;
	padding: 4px 8px;
	font-size: 11px;
	font-weight: 600;
	cursor: pointer;
	background: var(--vscode-button-background);
	color: var(--vscode-button-foreground);
}
.monaco-workbench .ade-scm-commit-btn:hover {
	background: var(--vscode-button-hoverBackground);
}
.monaco-workbench .ade-scm-commit-btn:disabled {
	opacity: 0.5;
	cursor: default;
}
.monaco-workbench .ade-scm-multidiff-btn {
	appearance: none;
	border: 1px solid var(--vscode-button-secondaryBackground, rgba(128,128,128,0.3));
	border-radius: 3px;
	padding: 3px 6px;
	font-size: 11px;
	cursor: pointer;
	background: var(--vscode-button-secondaryBackground);
	color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
	display: inline-flex;
	align-items: center;
	gap: 3px;
}
.monaco-workbench .ade-scm-group-actions {
	display: inline-flex;
	align-items: center;
	gap: 2px;
	margin-left: auto;
	margin-right: 4px;
	opacity: 0;
}
.monaco-workbench .ade-scm-group-row:hover .ade-scm-group-actions,
.monaco-workbench .ade-scm-group-actions:focus-within {
	opacity: 1;
}
.monaco-workbench .ade-scm-inline-action {
	width: 18px;
	height: 18px;
	font-size: 13px;
	opacity: 0;
}
.monaco-workbench .ade-scm-resource-row:hover .ade-scm-inline-action,
.monaco-workbench .ade-scm-inline-action:focus-visible {
	opacity: 1;
}
.monaco-workbench .ade-scm-numstat {
	font-size: 10px;
	font-family: var(--monaco-monospace-font);
	font-variant-numeric: tabular-nums;
	opacity: 0.82;
	flex-shrink: 0;
	padding: 0 2px;
}
`;
}

type AdeChangeTreeItem =
	| { readonly kind: 'group'; readonly group: ISCMResourceGroup; readonly resources: readonly ISCMResource[]; readonly projectUri: URI }
	| { readonly kind: 'resource'; readonly resource: ISCMResource; readonly projectUri: URI; readonly staged: boolean }
	| { readonly kind: 'remote-group'; readonly groupId: string; readonly label: string; readonly entries: readonly IAdeRemoteScmStatusEntry[]; readonly projectUri: URI; readonly staged: boolean }
	| { readonly kind: 'remote-resource'; readonly entry: IAdeRemoteScmStatusEntry; readonly projectUri: URI };

interface IChangeGroupTemplate {
	readonly label: HTMLElement;
	readonly actionsContainer: HTMLElement;
	readonly stageAllButton: HTMLElement;
	readonly unstageAllButton: HTMLElement;
	readonly discardAllButton: HTMLElement;
	readonly badge: CountBadge;
	readonly elementDisposables: DisposableStore;
	readonly templateDisposables: DisposableStore;
}

interface IChangeResourceTemplate {
	readonly row: HTMLElement;
	readonly fileLabel: IResourceLabel;
	readonly stageButton: HTMLElement;
	readonly unstageButton: HTMLElement;
	readonly discardButton: HTMLElement;
	readonly openDiffButton: HTMLElement;
	readonly openFileButton: HTMLElement;
	readonly numstatBadge: HTMLElement;
	readonly letterPill: HTMLElement;
	readonly decorationIcon: HTMLElement;
	readonly elementDisposables: DisposableStore;
	readonly templateDisposables: DisposableStore;
}

class AdeChangeGroupRenderer implements ITreeRenderer<AdeChangeTreeItem, FuzzyScore, IChangeGroupTemplate> {
	readonly templateId = 'ade-change-group';

	constructor(
		private readonly hoverService: IHoverService,
		private readonly onStageGroup: (item: Extract<AdeChangeTreeItem, { kind: 'group' | 'remote-group' }>) => void,
		private readonly onUnstageGroup: (item: Extract<AdeChangeTreeItem, { kind: 'group' | 'remote-group' }>) => void,
		private readonly onDiscardGroup: (item: Extract<AdeChangeTreeItem, { kind: 'group' | 'remote-group' }>) => void,
	) { }

	renderTemplate(container: HTMLElement): IChangeGroupTemplate {
		const templateDisposables = new DisposableStore();
		const row = append(container, $('.ade-scm-group-row'));
		const label = append(row, $('span.ade-scm-group-name'));
		const actionsContainer = append(row, $('span.ade-scm-group-actions'));

		const stageAllButton = append(actionsContainer, $('button.ade-icon-button.ade-scm-group-stage', {
			type: 'button',
			'aria-label': localize('adeStageAllChanges', "Stage All Changes"),
		}));
		stageAllButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.add));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), stageAllButton, localize('adeStageAllChanges', "Stage All Changes")));

		const unstageAllButton = append(actionsContainer, $('button.ade-icon-button.ade-scm-group-unstage', {
			type: 'button',
			'aria-label': localize('adeUnstageAllChanges', "Unstage All Changes"),
		}));
		unstageAllButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.remove));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), unstageAllButton, localize('adeUnstageAllChanges', "Unstage All Changes")));

		const discardAllButton = append(actionsContainer, $('button.ade-icon-button.ade-scm-group-discard', {
			type: 'button',
			'aria-label': localize('adeDiscardAllChanges', "Discard All Changes"),
		}));
		discardAllButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.discard));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), discardAllButton, localize('adeDiscardAllChanges', "Discard All Changes")));

		const badgeHost = append(row, $('span.ade-scm-group-count'));
		const badge = new CountBadge(badgeHost, {}, defaultCountBadgeStyles);
		return {
			label,
			actionsContainer,
			stageAllButton,
			unstageAllButton,
			discardAllButton,
			badge,
			elementDisposables: new DisposableStore(),
			templateDisposables,
		};
	}

	renderElement(node: ITreeNode<AdeChangeTreeItem, FuzzyScore>, _index: number, template: IChangeGroupTemplate): void {
		template.elementDisposables.clear();
		if (node.element.kind !== 'group' && node.element.kind !== 'remote-group') {
			return;
		}
		const groupItem = node.element;
		const isStaged = groupItem.kind === 'remote-group'
			? groupItem.staged
			: isStagedScmGroupId(groupItem.group.id);

		if (groupItem.kind === 'group') {
			template.label.textContent = groupItem.group.label;
			template.badge.setCount(groupItem.resources.length);
		} else {
			template.label.textContent = groupItem.label;
			template.badge.setCount(groupItem.entries.length);
		}

		template.stageAllButton.hidden = isStaged;
		template.discardAllButton.hidden = isStaged;
		template.unstageAllButton.hidden = !isStaged;

		template.elementDisposables.add(addDisposableListener(template.stageAllButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onStageGroup(groupItem);
		}));
		template.elementDisposables.add(addDisposableListener(template.unstageAllButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onUnstageGroup(groupItem);
		}));
		template.elementDisposables.add(addDisposableListener(template.discardAllButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onDiscardGroup(groupItem);
		}));
	}

	disposeElement(_node: ITreeNode<AdeChangeTreeItem, FuzzyScore>, _index: number, template: IChangeGroupTemplate): void {
		template.elementDisposables.clear();
	}

	disposeTemplate(template: IChangeGroupTemplate): void {
		template.elementDisposables.dispose();
		template.templateDisposables.dispose();
		template.badge.dispose();
	}
}

class AdeChangeResourceRenderer implements ITreeRenderer<AdeChangeTreeItem, FuzzyScore, IChangeResourceTemplate> {
	readonly templateId = 'ade-change-resource';

	constructor(
		private readonly labels: ResourceLabels,
		private readonly themeService: IThemeService,
		private readonly hoverService: IHoverService,
		private readonly onOpenFile: (resource: ISCMResource, projectUri: URI) => void,
		private readonly onOpenRemoteEntry: (entry: IAdeRemoteScmStatusEntry, projectUri: URI) => void,
		private readonly onOpenDiff: (resource: ISCMResource, projectUri: URI) => void,
		private readonly onOpenRemoteDiff: (entry: IAdeRemoteScmStatusEntry, projectUri: URI) => void,
		private readonly onStageItem: (item: Extract<AdeChangeTreeItem, { kind: 'resource' | 'remote-resource' }>) => void,
		private readonly onUnstageItem: (item: Extract<AdeChangeTreeItem, { kind: 'resource' | 'remote-resource' }>) => void,
		private readonly onDiscardItem: (item: Extract<AdeChangeTreeItem, { kind: 'resource' | 'remote-resource' }>) => void,
		private readonly getNumstat?: (uri: URI) => IAdeNumstat | undefined,
	) { }

	private applyLetter(pill: HTMLElement, letter: AdeChangeLetter, tooltip: string): void {
		pill.textContent = letter;
		pill.className = `ade-scm-letter letter-${letter}`;
		pill.setAttribute('aria-label', tooltip || letter);
	}

	renderTemplate(container: HTMLElement): IChangeResourceTemplate {
		const templateDisposables = new DisposableStore();
		const row = append(container, $('.ade-scm-resource-row'));
		const labelHost = append(row, $('.ade-scm-resource-label'));
		const fileLabel = templateDisposables.add(this.labels.create(labelHost, { supportHighlights: true, supportDescriptionHighlights: true }));

		const openDiffButton = append(row, $('button.ade-icon-button.ade-scm-open-diff', {
			type: 'button',
			'aria-label': localize('adeOpenChangedDiff', "Open Changes"),
		}));
		openDiffButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.diff));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), openDiffButton, localize('adeOpenChangedDiff', "Open Changes")));

		const openFileButton = append(row, $('button.ade-icon-button.ade-scm-open-file', {
			type: 'button',
			'aria-label': localize('adeOpenChangedFile', "Open File"),
		}));
		openFileButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.goToFile));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), openFileButton, localize('adeOpenChangedFile', "Open File")));

		const discardButton = append(row, $('button.ade-icon-button.ade-scm-inline-action.ade-scm-discard', {
			type: 'button',
			'aria-label': localize('adeDiscardChanges', "Discard Changes"),
		}));
		discardButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.discard));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), discardButton, localize('adeDiscardChanges', "Discard Changes")));

		const stageButton = append(row, $('button.ade-icon-button.ade-scm-inline-action.ade-scm-stage', {
			type: 'button',
			'aria-label': localize('adeStageChanges', "Stage Changes"),
		}));
		stageButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.add));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), stageButton, localize('adeStageChanges', "Stage Changes")));

		const unstageButton = append(row, $('button.ade-icon-button.ade-scm-inline-action.ade-scm-unstage', {
			type: 'button',
			'aria-label': localize('adeUnstageChanges', "Unstage Changes"),
		}));
		unstageButton.classList.add(...ThemeIcon.asClassNameArray(Codicon.remove));
		templateDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), unstageButton, localize('adeUnstageChanges', "Unstage Changes")));

		const numstatBadge = append(row, $('span.ade-scm-numstat'));
		const decorationIcon = append(row, $('span.ade-scm-decoration-icon'));
		const letterPill = append(row, $('span.ade-scm-letter'));
		return {
			row,
			fileLabel,
			stageButton,
			unstageButton,
			discardButton,
			openDiffButton,
			openFileButton,
			numstatBadge,
			letterPill,
			decorationIcon,
			elementDisposables: new DisposableStore(),
			templateDisposables,
		};
	}

	renderElement(node: ITreeNode<AdeChangeTreeItem, FuzzyScore>, _index: number, template: IChangeResourceTemplate): void {
		template.elementDisposables.clear();
		if (node.element.kind === 'remote-resource') {
			const item = node.element;
			const { entry, projectUri } = item;
			const uri = joinPath(projectUri, entry.relativePath);
			const relDir = entry.relativePath.includes('/') ? entry.relativePath.slice(0, entry.relativePath.lastIndexOf('/')) : undefined;
			const statusTooltip = entry.status === 'A'
				? localize('adeRemoteAdded', "Added")
				: entry.status === 'D'
					? localize('adeRemoteDeleted', "Deleted")
					: entry.status === 'U'
						? localize('adeRemoteUntracked', "Untracked")
						: entry.status === 'R'
							? localize('adeRemoteRenamed', "Renamed")
							: localize('adeRemoteModified', "Modified");
			template.row.classList.toggle('faded', false);
			template.fileLabel.setResource({
				resource: uri,
				name: basename(uri),
				description: relDir,
			}, {
				fileKind: FileKind.FILE,
				strikethrough: entry.status === 'D',
				title: `${formatProjectDisplayPath(uri)} • ${statusTooltip}`,
				fileDecorations: { colors: false, badges: false },
			});
			template.stageButton.hidden = entry.staged;
			template.discardButton.hidden = entry.staged;
			template.unstageButton.hidden = !entry.staged;

			const rawStat = entry as unknown as Partial<IAdeNumstat>;
			const statText = formatAdeNumstat(
				typeof rawStat.added === 'number' || typeof rawStat.removed === 'number'
					? { added: rawStat.added ?? 0, removed: rawStat.removed ?? 0 }
					: this.getNumstat?.(uri),
			);
			template.numstatBadge.textContent = statText;
			template.numstatBadge.hidden = !statText;

			template.elementDisposables.add(addDisposableListener(template.openFileButton, EventType.CLICK, event => {
				EventHelper.stop(event, true);
				this.onOpenRemoteEntry(entry, projectUri);
			}));
			template.elementDisposables.add(addDisposableListener(template.openDiffButton, EventType.CLICK, event => {
				EventHelper.stop(event, true);
				this.onOpenRemoteDiff(entry, projectUri);
			}));
			template.elementDisposables.add(addDisposableListener(template.stageButton, EventType.CLICK, event => {
				EventHelper.stop(event, true);
				this.onStageItem(item);
			}));
			template.elementDisposables.add(addDisposableListener(template.unstageButton, EventType.CLICK, event => {
				EventHelper.stop(event, true);
				this.onUnstageItem(item);
			}));
			template.elementDisposables.add(addDisposableListener(template.discardButton, EventType.CLICK, event => {
				EventHelper.stop(event, true);
				this.onDiscardItem(item);
			}));
			this.applyLetter(template.letterPill, normalizeRemoteLetter(entry.status), statusTooltip);
			template.elementDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), template.letterPill, statusTooltip));
			const statusIcon = entry.status === 'A' || entry.status === 'U'
				? Codicon.diffAdded
				: entry.status === 'D'
					? Codicon.diffRemoved
					: Codicon.diffModified;
			template.decorationIcon.className = `ade-scm-decoration-icon ${ThemeIcon.asClassName(statusIcon)}`;
			template.decorationIcon.style.color = '';
			template.decorationIcon.style.backgroundImage = '';
			template.decorationIcon.style.display = '';
			template.elementDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), template.decorationIcon, statusTooltip));
			return;
		}
		if (node.element.kind !== 'resource') {
			return;
		}
		const item = node.element;
		const { resource, projectUri, staged } = item;
		const uri = resource.sourceUri;
		const rel = relativePath(projectUri, uri);
		const relDir = rel && rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : undefined;
		const theme = this.themeService.getColorTheme();
		const icon = isDark(theme.type) ? (resource.decorations.iconDark ?? resource.decorations.icon) : resource.decorations.icon;
		const tooltip = resource.decorations.tooltip ?? '';
		const displayPath = formatProjectDisplayPath(uri);

		template.row.classList.toggle('faded', Boolean(resource.decorations.faded));
		template.fileLabel.setResource({
			resource: uri,
			name: basename(uri),
			description: relDir,
		}, {
			fileKind: FileKind.FILE,
			strikethrough: resource.decorations.strikeThrough,
			title: tooltip ? `${displayPath} • ${tooltip}` : displayPath,
			fileDecorations: { colors: false, badges: !icon },
		});

		template.stageButton.hidden = staged;
		template.discardButton.hidden = staged;
		template.unstageButton.hidden = !staged;

		const statText = formatAdeNumstat(this.getNumstat?.(uri));
		template.numstatBadge.textContent = statText;
		template.numstatBadge.hidden = !statText;

		template.elementDisposables.add(addDisposableListener(template.openFileButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onOpenFile(resource, projectUri);
		}));
		template.elementDisposables.add(addDisposableListener(template.openDiffButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onOpenDiff(resource, projectUri);
		}));
		template.elementDisposables.add(addDisposableListener(template.stageButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onStageItem(item);
		}));
		template.elementDisposables.add(addDisposableListener(template.unstageButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onUnstageItem(item);
		}));
		template.elementDisposables.add(addDisposableListener(template.discardButton, EventType.CLICK, event => {
			EventHelper.stop(event, true);
			this.onDiscardItem(item);
		}));
		this.applyLetter(template.letterPill, resolveAdeChangeLetter(resource), tooltip);

		if (icon) {
			if (ThemeIcon.isThemeIcon(icon)) {
				template.decorationIcon.className = `ade-scm-decoration-icon ${ThemeIcon.asClassName(icon)}`;
				template.decorationIcon.style.color = icon.color ? (theme.getColor(icon.color.id)?.toString() ?? '') : '';
				template.decorationIcon.style.backgroundImage = '';
			} else {
				template.decorationIcon.className = 'ade-scm-decoration-icon';
				template.decorationIcon.style.color = '';
				template.decorationIcon.style.backgroundImage = asCSSUrl(icon);
			}
			template.decorationIcon.style.display = '';
			template.elementDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), template.decorationIcon, tooltip));
		} else {
			template.decorationIcon.className = 'ade-scm-decoration-icon';
			template.decorationIcon.style.color = '';
			template.decorationIcon.style.backgroundImage = '';
			template.decorationIcon.style.display = 'none';
		}
	}

	disposeElement(_node: ITreeNode<AdeChangeTreeItem, FuzzyScore>, _index: number, template: IChangeResourceTemplate): void {
		template.elementDisposables.clear();
	}

	disposeTemplate(template: IChangeResourceTemplate): void {
		template.elementDisposables.dispose();
		template.templateDisposables.dispose();
	}
}

export class AdeChangesView extends ViewPane {
	private tree: WorkbenchAsyncDataTree<AdeChangeTreeItem[], AdeChangeTreeItem, FuzzyScore> | undefined;
	private treeContainer: HTMLElement | undefined;
	private emptyContainer: HTMLElement | undefined;
	private emptyActions: HTMLElement | undefined;
	private commitBoxContainer: HTMLElement | undefined;
	private commitInput: HTMLTextAreaElement | undefined;
	private commitButton: HTMLButtonElement | undefined;
	private summaryContainer: HTMLElement | undefined;
	private lastBodyHeight = 0;
	private lastBodyWidth = 0;
	private readonly repoDisposables = this._register(new DisposableStore());
	private readonly triedGitOpen = new Set<string>();
	private readonly refreshQueue = new Sequencer();
	private readonly numstatCache = new Map<string, IAdeNumstat>();
	private currentRepository: ISCMRepository | undefined;
	private currentProjectKey: string | undefined;
	private readonly cloudHosts: IAdeCloudHostBackendService | undefined;
	private readonly viewsService: IViewsService | undefined;
	private readonly editorService: IEditorService | undefined;
	private readonly notificationService: INotificationService | undefined;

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
		@IProjectNavigationService private readonly projectNavigation: IProjectNavigationService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
		@IAdeEditorService private readonly adeEditors: IAdeEditorService,
		@ISCMService private readonly scmService: ISCMService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@ICommandService private readonly commandService: ICommandService,
		@IFileService private readonly fileService: IFileService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@ILabelService private readonly labelService: ILabelService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		[this.cloudHosts, this.viewsService, this.editorService, this.notificationService] = instantiationService.invokeFunction(accessor => {
			let cloud: IAdeCloudHostBackendService | undefined;
			let views: IViewsService | undefined;
			let editors: IEditorService | undefined;
			let notifications: INotificationService | undefined;
			try { cloud = accessor.get(IAdeCloudHostBackendService); } catch { cloud = undefined; }
			try { views = accessor.get(IViewsService); } catch { views = undefined; }
			try { editors = accessor.get(IEditorService); } catch { editors = undefined; }
			try { notifications = accessor.get(INotificationService); } catch { notifications = undefined; }
			return [cloud, views, editors, notifications] as const;
		});
		const syncActiveProjectIfChanged = () => {
			const next = this.getActiveProject();
			const nextKey = next ? this.uriIdentityService.extUri.getComparisonKey(next.uri) : undefined;
			if (nextKey === this.currentProjectKey && nextKey !== undefined) {
				return;
			}
			void this.refresh();
		};
		this._register(Event.any(
			projectNavigation.onDidChangeProject,
			projectNavigation.onDidChangeSelectedProject,
			this.editorService?.onDidActiveEditorChange ?? Event.None,
		)(() => {
			syncActiveProjectIfChanged();
		}));
		this._register(adeProjects.onDidChange(kind => {
			if (kind === 'selection' || kind === 'order') {
				syncActiveProjectIfChanged();
				return;
			}
			void this.refresh();
		}));
		this._register(Event.any(
			scmService.onDidAddRepository,
			scmService.onDidRemoveRepository,
			themeService.onDidColorThemeChange,
		)(() => {
			void this.refresh();
		}));
		this._register(fileService.onDidFilesChange(e => {
			const active = this.getActiveProject();
			if (active && active.uri.scheme === AEXUS_SSH_SCHEME && e.affects(active.uri)) {
				void this.refresh();
			}
		}));
	}

	private getActiveProject(): IAdeProject | undefined {
		return resolveInspectorActiveProject(this.adeEditors, this.adeProjects, this.projectNavigation);
	}

	get activeProjectUri(): URI | undefined {
		return this.getActiveProject()?.uri;
	}

	private async openBackingFile(resource: ISCMResource, projectUri: URI): Promise<void> {
		if (resource.decorations.strikeThrough && !(await this.fileService.exists(resource.sourceUri))) {
			const original = await resource.resourceGroup.provider.getOriginalResource(resource.sourceUri);
			if (original) {
				await this.adeEditors.openFile(original, projectUri);
				return;
			}
		}
		await this.adeEditors.openFile(resource.sourceUri, projectUri);
	}

	private async openRemoteScmDiff(entry: IAdeRemoteScmStatusEntry, projectUri: URI, options?: IEditorOptions): Promise<void> {
		const modifiedUri = joinPath(projectUri, entry.relativePath);
		const headQuery = new URLSearchParams({
			root: projectUri.path || '/',
			rel: entry.relativePath,
		}).toString();
		const headUri = URI.from({
			scheme: AEXUS_SSH_GIT_HEAD_SCHEME,
			authority: projectUri.authority,
			path: `/${entry.relativePath.replace(/^\/+/, '')}`,
			query: headQuery,
		});
		if (entry.status === 'U' || entry.status === 'A') {
			await this.adeEditors.openFile(modifiedUri, projectUri, options);
			return;
		}
		if (entry.status === 'D') {
			await this.adeEditors.openFile(headUri, projectUri, options);
			return;
		}
		await this.adeEditors.openDiff(
			headUri,
			modifiedUri,
			localize('adeWorkingTreeDiff', "{0} (Working Tree)", basename(modifiedUri)),
			projectUri,
			options,
		);
	}

	private async openRemoteBackingFile(entry: IAdeRemoteScmStatusEntry, projectUri: URI): Promise<void> {
		if (entry.status === 'D') {
			await this.openRemoteScmDiff(entry, projectUri);
			return;
		}
		await this.adeEditors.openFile(joinPath(projectUri, entry.relativePath), projectUri);
	}

	private async stageItems(items: readonly Extract<AdeChangeTreeItem, { kind: 'resource' | 'remote-resource' }>[]): Promise<void> {
		if (items.length === 0) {
			return;
		}
		const first = items[0];
		if (first.kind === 'remote-resource') {
			const relPaths = items
				.filter((i): i is Extract<AdeChangeTreeItem, { kind: 'remote-resource' }> => i.kind === 'remote-resource')
				.map(i => i.entry.relativePath);
			if (this.cloudHosts?.remoteGitStage && relPaths.length > 0) {
				try {
					await this.cloudHosts.remoteGitStage(first.projectUri.authority, first.projectUri.path || '/', relPaths);
					await this.refresh();
				} catch (error) {
					this.notificationService?.error(error);
				}
			}
			return;
		}
		const resources = items
			.filter((i): i is Extract<AdeChangeTreeItem, { kind: 'resource' }> => i.kind === 'resource')
			.map(i => i.resource);
		if (resources.length > 0) {
			try {
				await this.commandService.executeCommand('git.stage', ...resources);
				await this.refresh();
			} catch (error) {
				this.notificationService?.error(error);
			}
		}
	}

	private async unstageItems(items: readonly Extract<AdeChangeTreeItem, { kind: 'resource' | 'remote-resource' }>[]): Promise<void> {
		if (items.length === 0) {
			return;
		}
		const first = items[0];
		if (first.kind === 'remote-resource') {
			const relPaths = items
				.filter((i): i is Extract<AdeChangeTreeItem, { kind: 'remote-resource' }> => i.kind === 'remote-resource')
				.map(i => i.entry.relativePath);
			if (this.cloudHosts?.remoteGitUnstage && relPaths.length > 0) {
				try {
					await this.cloudHosts.remoteGitUnstage(first.projectUri.authority, first.projectUri.path || '/', relPaths);
					await this.refresh();
				} catch (error) {
					this.notificationService?.error(error);
				}
			}
			return;
		}
		const resources = items
			.filter((i): i is Extract<AdeChangeTreeItem, { kind: 'resource' }> => i.kind === 'resource')
			.map(i => i.resource);
		if (resources.length > 0) {
			try {
				await this.commandService.executeCommand('git.unstage', ...resources);
				await this.refresh();
			} catch (error) {
				this.notificationService?.error(error);
			}
		}
	}

	private async discardItems(items: readonly Extract<AdeChangeTreeItem, { kind: 'resource' | 'remote-resource' }>[]): Promise<void> {
		if (items.length === 0) {
			return;
		}
		const first = items[0];
		if (first.kind === 'remote-resource') {
			const relPaths = items
				.filter((i): i is Extract<AdeChangeTreeItem, { kind: 'remote-resource' }> => i.kind === 'remote-resource')
				.map(i => i.entry.relativePath);
			if (this.cloudHosts?.remoteGitDiscard && relPaths.length > 0) {
				try {
					await this.cloudHosts.remoteGitDiscard(first.projectUri.authority, first.projectUri.path || '/', relPaths);
					await this.refresh();
				} catch (error) {
					this.notificationService?.error(error);
				}
			}
			return;
		}
		const resources = items
			.filter((i): i is Extract<AdeChangeTreeItem, { kind: 'resource' }> => i.kind === 'resource')
			.map(i => i.resource);
		if (resources.length > 0) {
			try {
				await this.commandService.executeCommand('git.clean', ...resources);
				await this.refresh();
			} catch (error) {
				this.notificationService?.error(error);
			}
		}
	}

	private async stageGroup(groupItem: Extract<AdeChangeTreeItem, { kind: 'group' | 'remote-group' }>): Promise<void> {
		if (groupItem.kind === 'remote-group') {
			await this.stageItems(groupItem.entries.map(entry => ({ kind: 'remote-resource' as const, entry, projectUri: groupItem.projectUri })));
			return;
		}
		await this.stageItems(groupItem.resources.map(resource => ({ kind: 'resource' as const, resource, projectUri: groupItem.projectUri, staged: false })));
	}

	private async unstageGroup(groupItem: Extract<AdeChangeTreeItem, { kind: 'group' | 'remote-group' }>): Promise<void> {
		if (groupItem.kind === 'remote-group') {
			await this.unstageItems(groupItem.entries.map(entry => ({ kind: 'remote-resource' as const, entry, projectUri: groupItem.projectUri })));
			return;
		}
		await this.unstageItems(groupItem.resources.map(resource => ({ kind: 'resource' as const, resource, projectUri: groupItem.projectUri, staged: true })));
	}

	private async discardGroup(groupItem: Extract<AdeChangeTreeItem, { kind: 'group' | 'remote-group' }>): Promise<void> {
		if (groupItem.kind === 'remote-group') {
			await this.discardItems(groupItem.entries.map(entry => ({ kind: 'remote-resource' as const, entry, projectUri: groupItem.projectUri })));
			return;
		}
		await this.discardItems(groupItem.resources.map(resource => ({ kind: 'resource' as const, resource, projectUri: groupItem.projectUri, staged: false })));
	}

	private async commitChanges(): Promise<void> {
		const message = this.commitInput?.value.trim() ?? '';
		if (!message) {
			this.commitInput?.focus();
			return;
		}
		const project = this.getActiveProject();
		if (!project) {
			return;
		}
		if (this.commitButton) {
			this.commitButton.disabled = true;
		}
		try {
			if (project.uri.scheme === AEXUS_SSH_SCHEME) {
				if (!this.cloudHosts?.remoteGitCommit) {
					this.notificationService?.warn(localize('adeRemoteCommitUnsupported', "Remote Git commit is not available on this host."));
					return;
				}
				await this.cloudHosts.remoteGitCommit(project.uri.authority, project.uri.path || '/', message);
				if (this.commitInput) {
					this.commitInput.value = '';
				}
				this.notificationService?.status(`$(git-commit) ${localize('adeRemoteCommitSuccess', "Committed changes on {0}", project.uri.authority)}`, { hideAfter: 2600 });
				await this.refresh();
				return;
			}

			const repository = findProjectScmRepository(this.scmService, this.uriIdentityService, project.uri);
			if (!repository) {
				return;
			}
			repository.input.setValue(message, false);
			await this.commandService.executeCommand('git.commit', repository.provider.rootUri);
			if (this.commitInput) {
				this.commitInput.value = '';
			}
			await this.refresh();
		} catch (error) {
			this.notificationService?.error(error);
		} finally {
			if (this.commitButton) {
				this.commitButton.disabled = false;
			}
		}
	}

	private renderCommitBox(container: HTMLElement): HTMLElement {
		const box = append(container, $('.ade-scm-commit-box'));
		box.hidden = true;

		const chipsRow = append(box, $('.ade-scm-commit-chips'));
		for (const chip of CONVENTIONAL_COMMIT_CHIPS) {
			const chipBtn = append(chipsRow, $('button.ade-scm-chip', { type: 'button', title: localize('adeInsertChip', "Prefix commit with {0}", chip) }, chip));
			this._register(addDisposableListener(chipBtn, EventType.CLICK, () => {
				if (!this.commitInput) {
					return;
				}
				this.commitInput.value = applyConventionalCommitChip(this.commitInput.value, chip);
				this.commitInput.focus();
				const len = this.commitInput.value.length;
				this.commitInput.setSelectionRange(len, len);
			}));
		}

		const textarea = this.commitInput = append(box, $('textarea.ade-scm-commit-input', {
			rows: '2',
			placeholder: localize('adeCommitPlaceholder', "Message (⌘Enter to commit)"),
			'aria-label': localize('adeCommitAriaLabel', "Commit message"),
		})) as HTMLTextAreaElement;

		this._register(addDisposableListener(textarea, EventType.KEY_DOWN, event => {
			if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
				EventHelper.stop(event, true);
				void this.commitChanges();
			}
		}));

		const actionsRow = append(box, $('.ade-scm-commit-actions'));
		const commitBtn = this.commitButton = append(actionsRow, $('button.ade-scm-commit-btn', {
			type: 'button',
		}, localize('adeCommitButton', "Commit"))) as HTMLButtonElement;
		this._register(addDisposableListener(commitBtn, EventType.CLICK, () => {
			void this.commitChanges();
		}));

		const multiDiffBtn = append(actionsRow, $('button.ade-scm-multidiff-btn', {
			type: 'button',
			title: localize('adeOpenMultiDiffTitle', "Open All Changes in Multi-Diff (⌘⇧⌥D)"),
		}));
		const diffIcon = append(multiDiffBtn, $('span', { 'aria-hidden': 'true' }));
		diffIcon.classList.add(...ThemeIcon.asClassNameArray(Codicon.diffMultiple));
		append(multiDiffBtn, $('span', {}, localize('adeMultiDiffShort', "Diff")));
		this._register(addDisposableListener(multiDiffBtn, EventType.CLICK, () => {
			const project = this.getActiveProject();
			if (project && this.editorService) {
				void openAdeProjectMultiDiff(this.editorService, project.uri, project.name, 'all');
			}
		}));

		return box;
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		ensureAdeInspectorExtraStyles(container);
		container.classList.add('ade-inspector-view-body');
		this.emptyContainer = append(container, $('.ade-inspector-empty.ade-changes-empty'));
		this.emptyActions = this.renderEmptyActions(container);
		this.commitBoxContainer = this.renderCommitBox(container);
		this.summaryContainer = append(container, $('.ade-changes-summary', { role: 'status' }));
		this.summaryContainer.hidden = true;
		const treeContainer = this.treeContainer = append(container, $('.ade-changes-tree.explorer-folders-view'));
		this._register(createFileIconThemableTreeContainerScope(treeContainer, this.themeService));
		const labels = this._register(this.instantiationService.createInstance(ResourceLabels, { onDidChangeVisibility: this.onDidChangeBodyVisibility }));

		const changesDnd: ITreeDragAndDrop<AdeChangeTreeItem> = {
			getDragURI: element => {
				if (element.kind === 'resource') {
					return element.resource.sourceUri.toString();
				}
				if (element.kind === 'remote-resource') {
					return joinPath(element.projectUri, element.entry.relativePath).toString();
				}
				return null;
			},
			getDragLabel: elements => {
				const uris = elements
					.map(el => el.kind === 'resource'
						? el.resource.sourceUri
						: el.kind === 'remote-resource'
							? joinPath(el.projectUri, el.entry.relativePath)
							: undefined)
					.filter((u): u is URI => Boolean(u));
				if (uris.length === 1) {
					return basename(uris[0]);
				}
				return uris.length > 1 ? localize('adeDragMultipleFiles', "{0} files", uris.length) : undefined;
			},
			onDragStart: (data, originalEvent) => {
				const raw = data.getData();
				const elements = Array.isArray(raw) ? raw as AdeChangeTreeItem[] : [];
				const uris = elements
					.map(el => el.kind === 'resource'
						? el.resource.sourceUri
						: el.kind === 'remote-resource'
							? joinPath(el.projectUri, el.entry.relativePath)
							: undefined)
					.filter((u): u is URI => Boolean(u));
				if (uris.length > 0) {
					this.instantiationService.invokeFunction(accessor => fillEditorsDragData(accessor, uris, originalEvent));
				}
			},
			onDragOver: () => false,
			drop: () => { },
			dispose: () => { },
		};

		const tree = this.tree = this._register(this.instantiationService.createInstance(
			WorkbenchAsyncDataTree<AdeChangeTreeItem[], AdeChangeTreeItem, FuzzyScore>,
			'AdeChanges',
			treeContainer,
			{
				getHeight: () => 22,
				getTemplateId: item => (item.kind === 'group' || item.kind === 'remote-group') ? 'ade-change-group' : 'ade-change-resource',
			},
			[
				new AdeChangeGroupRenderer(
					this.hoverService,
					groupItem => { void this.stageGroup(groupItem); },
					groupItem => { void this.unstageGroup(groupItem); },
					groupItem => { void this.discardGroup(groupItem); },
				),
				new AdeChangeResourceRenderer(
					labels,
					this.themeService,
					this.hoverService,
					(resource, projectUri) => {
						void this.openBackingFile(resource, projectUri);
					},
					(entry, projectUri) => {
						void this.openRemoteBackingFile(entry, projectUri);
					},
					(resource, projectUri) => {
						void openScmResourceInAde(this.adeEditors, resource, projectUri);
					},
					(entry, projectUri) => {
						void this.openRemoteScmDiff(entry, projectUri);
					},
					item => { void this.stageItems([item]); },
					item => { void this.unstageItems([item]); },
					item => { void this.discardItems([item]); },
					uri => this.numstatCache.get(uri.toString()),
				),
			],
			{
				hasChildren: item => Array.isArray(item) || item.kind === 'group' || item.kind === 'remote-group',
				getChildren: item => Array.isArray(item)
					? item
					: item.kind === 'group'
						? item.resources.map(resource => ({
							kind: 'resource' as const,
							resource,
							projectUri: item.projectUri,
							staged: isStagedScmGroupId(item.group.id),
						}))
						: item.kind === 'remote-group'
							? item.entries.map(entry => ({ kind: 'remote-resource' as const, entry, projectUri: item.projectUri }))
							: [],
			},
			{
				identityProvider: {
					getId: item => item.kind === 'group'
						? `group:${item.group.provider.id}:${item.group.id}`
						: item.kind === 'remote-group'
							? `remote-group:${item.projectUri.toString()}:${item.groupId}`
							: item.kind === 'remote-resource'
								? `remote-resource:${item.projectUri.toString()}:${item.entry.staged ? 'staged' : 'wt'}:${item.entry.relativePath}`
								: `resource:${item.resource.resourceGroup.provider.id}:${item.resource.resourceGroup.id}:${item.resource.sourceUri.toString()}`,
				},
				accessibilityProvider: {
					getWidgetAriaLabel: () => localize('adeChangesAria', "Project Changes"),
					getAriaLabel: item => item.kind === 'group'
						? item.group.label
						: item.kind === 'remote-group'
							? item.label
							: item.kind === 'remote-resource'
								? basename(joinPath(item.projectUri, item.entry.relativePath))
								: basename(item.resource.sourceUri),
				},
				dnd: changesDnd,
				renderIndentGuides: RenderIndentGuides.Always,
				expandOnlyOnTwistieClick: false,
				indent: 12,
				multipleSelectionSupport: true,
			},
		));

		this._register(tree.onDidOpen(event => {
			if (event.element?.kind === 'resource') {
				void openScmResourceInAde(this.adeEditors, event.element.resource, event.element.projectUri, event.editorOptions);
			} else if (event.element?.kind === 'remote-resource') {
				void this.openRemoteScmDiff(event.element.entry, event.element.projectUri, event.editorOptions);
			}
		}));

		this._register(tree.onContextMenu(event => {
			if (event.element?.kind === 'remote-resource') {
				const { entry, projectUri } = event.element;
				const uri = joinPath(projectUri, entry.relativePath);
				tree.setFocus([event.element]);
				this.contextMenuService.showContextMenu({
					getAnchor: () => event.anchor,
					getActions: () => [
						toAction({
							id: 'ade.changes.openRemoteDiff',
							label: localize('adeOpenChanges', "Open Changes"),
							run: () => this.openRemoteScmDiff(entry, projectUri),
						}),
						toAction({
							id: 'ade.changes.openRemoteFile',
							label: localize('adeOpenFile', "Open File"),
							run: () => this.openRemoteBackingFile(entry, projectUri),
						}),
						new Separator(),
						toAction({
							id: 'ade.changes.copyRemotePath',
							label: localize('copyPath', "Copy Path"),
							run: () => this.clipboardService.writeText(formatProjectDisplayPath(uri)),
						}),
						toAction({
							id: 'ade.changes.copyRemoteRelativePath',
							label: localize('copyRelativePath', "Copy Relative Path"),
							run: () => this.clipboardService.writeText(entry.relativePath),
						}),
					],
				});
				return;
			}
			if (event.element?.kind !== 'resource') {
				return;
			}
			const { resource, projectUri } = event.element;
			tree.setFocus([event.element]);
			this.contextMenuService.showContextMenu({
				getAnchor: () => event.anchor,
				getActions: () => [
					toAction({
						id: 'ade.changes.openDiff',
						label: localize('adeOpenChanges', "Open Changes"),
						run: () => openScmResourceInAde(this.adeEditors, resource, projectUri),
					}),
					toAction({
						id: 'ade.changes.openFile',
						label: localize('adeOpenFile', "Open File"),
						run: () => this.openBackingFile(resource, projectUri),
					}),
					new Separator(),
					toAction({
						id: 'ade.changes.copyPath',
						label: localize('copyPath', "Copy Path"),
						run: () => this.clipboardService.writeText(this.labelService.getUriLabel(resource.sourceUri, { noPrefix: true })),
					}),
					toAction({
						id: 'ade.changes.copyRelativePath',
						label: localize('copyRelativePath', "Copy Relative Path"),
						run: () => this.clipboardService.writeText(relativePath(projectUri, resource.sourceUri) ?? basename(resource.sourceUri)),
					}),
				],
			});
		}));

		void this.refresh();
	}

	private renderEmptyActions(container: HTMLElement): HTMLElement {
		const actions = append(container, $('.ade-inspector-empty-actions'));
		actions.hidden = true;
		const addAction = (icon: ThemeIcon, label: string, run: () => void) => {
			const btn = append(actions, $('button.ade-inspector-empty-action', { type: 'button' }));
			const ico = append(btn, $('span', { 'aria-hidden': 'true' }));
			ico.classList.add(...ThemeIcon.asClassNameArray(icon));
			append(btn, $('span', {}, label));
			this._register(addDisposableListener(btn, EventType.CLICK, run));
		};
		addAction(Codicon.files, localize('adeChangesOpenFiles', "Open Files"), () => {
			if (this.viewsService) {
				void this.viewsService.openView(ADE_FILES_VIEW_ID, true);
			} else {
				void this.commandService.executeCommand(`${ADE_FILES_VIEW_ID}.focus`).catch(() => undefined);
			}
		});
		addAction(Codicon.refresh, localize('adeChangesRefresh', "Refresh"), () => {
			void this.refresh();
		});
		return actions;
	}

	private showEmpty(message: string, withActions: boolean): void {
		if (!this.emptyContainer || !this.treeContainer) {
			return;
		}
		this.emptyContainer.textContent = message;
		this.emptyContainer.hidden = false;
		this.emptyContainer.classList.toggle('no-project', !withActions);
		if (this.emptyActions) {
			this.emptyActions.hidden = !withActions;
		}
		if (this.commitBoxContainer) {
			this.commitBoxContainer.hidden = true;
		}
		this.treeContainer.hidden = true;
		this.updateSummary(undefined);
	}

	private showTree(): void {
		if (!this.emptyContainer || !this.treeContainer) {
			return;
		}
		this.emptyContainer.hidden = true;
		if (this.emptyActions) {
			this.emptyActions.hidden = true;
		}
		if (this.commitBoxContainer) {
			this.commitBoxContainer.hidden = false;
		}
		this.treeContainer.hidden = false;
		this.layoutTree();
	}

	private updateSummary(summary: IAdeChangesSummary | undefined): void {
		const host = this.summaryContainer;
		const hadSummary = Boolean(host && !host.hidden);
		this.updateTitleDescription(summary && summary.total > 0 ? String(summary.total) : undefined);
		if (!host) {
			return;
		}
		clearNode(host);
		host.hidden = !summary || summary.total === 0;
		if (summary && summary.total > 0) {
			append(host, $('span.ade-changes-summary-total', {}, summary.total === 1
				? localize('adeChangesOneFile', "1 file")
				: localize('adeChangesFiles', "{0} files", summary.total)));
			const addCount = (letter: AdeChangeLetter, count: number, label: string) => {
				if (count <= 0) {
					return;
				}
				append(host, $('span.ade-changes-summary-sep', { 'aria-hidden': 'true' }, '\u00b7'));
				const part = append(host, $(`span.ade-changes-summary-part.letter-${letter}`, { title: label, 'aria-label': `${label}: ${count}` }));
				append(part, $(`span.ade-scm-letter.letter-${letter}`, { 'aria-hidden': 'true' }, letter));
				append(part, $('span.ade-changes-summary-count', {}, String(count)));
			};
			addCount('A', summary.added, localize('adeChangesAdded', "Added"));
			addCount('M', summary.modified, localize('adeChangesModified', "Modified"));
			addCount('D', summary.deleted, localize('adeChangesDeleted', "Deleted"));
		}
		if (hadSummary !== Boolean(!host.hidden)) {
			this.layoutTree();
		}
	}

	private layoutTree(): void {
		if (this.lastBodyHeight <= 0) {
			return;
		}
		const commitBoxHeight = this.commitBoxContainer && !this.commitBoxContainer.hidden ? this.commitBoxContainer.offsetHeight : 0;
		const summaryHeight = this.summaryContainer && !this.summaryContainer.hidden ? this.summaryContainer.offsetHeight : 0;
		this.tree?.layout(Math.max(0, this.lastBodyHeight - commitBoxHeight - summaryHeight), this.lastBodyWidth);
	}

	private bindRepositoryListeners(repository: ISCMRepository | undefined): void {
		if (this.currentRepository === repository) {
			return;
		}
		this.currentRepository = repository;
		this.repoDisposables.clear();
		if (!repository) {
			return;
		}
		const bindGroups = () => {
			for (const group of repository.provider.groups) {
				this.repoDisposables.add(group.onDidChange(() => { void this.refresh(); }));
				this.repoDisposables.add(group.onDidChangeResources(() => { void this.refresh(); }));
			}
		};
		this.repoDisposables.add(repository.provider.onDidChangeResourceGroups(() => {
			this.currentRepository = undefined;
			this.bindRepositoryListeners(repository);
			void this.refresh();
		}));
		this.repoDisposables.add(repository.provider.onDidChangeResources(() => { void this.refresh(); }));
		bindGroups();
	}

	async refresh(): Promise<void> {
		await this.refreshQueue.queue(async () => {
			if (!this.tree || !this.emptyContainer || !this.treeContainer) {
				return;
			}
			const project = this.getActiveProject();
			if (!project) {
				this.currentProjectKey = undefined;
				this.bindRepositoryListeners(undefined);
				this.showEmpty(localize('adeSelectProjectForChanges', "Select a project to view changes"), false);
				await this.tree.setInput([]);
				return;
			}
			this.currentProjectKey = this.uriIdentityService.extUri.getComparisonKey(project.uri);

			if (project.uri.scheme === AEXUS_SSH_SCHEME && this.cloudHosts) {
				this.bindRepositoryListeners(undefined);
				let entries: readonly IAdeRemoteScmStatusEntry[] = [];
				try {
					entries = await this.cloudHosts.remoteGitStatus(project.uri.authority, project.uri.path || '/');
				} catch {
					entries = [];
				}
				sharedRemoteGitDecorationsProvider.updateProjectStatus(project.uri, entries);
				if (entries.length === 0) {
					this.showEmpty(localize('adeNoChangesInProject', "No changes in {0}", project.name), true);
					await this.tree.setInput([]);
					return;
				}
				const staged = entries.filter(e => e.staged);
				const working = entries.filter(e => !e.staged);
				const remoteGroups: AdeChangeTreeItem[] = [];
				if (staged.length > 0) {
					remoteGroups.push({
						kind: 'remote-group',
						groupId: 'staged',
						label: localize('adeRemoteStagedChanges', "Staged Changes"),
						entries: staged,
						projectUri: project.uri,
						staged: true,
					});
				}
				if (working.length > 0) {
					remoteGroups.push({
						kind: 'remote-group',
						groupId: 'changes',
						label: localize('adeRemoteWorkingChanges', "Changes"),
						entries: working,
						projectUri: project.uri,
						staged: false,
					});
				}
				this.showTree();
				this.updateSummary(summarizeAdeChangeLetters(entries.map(entry => normalizeRemoteLetter(entry.status))));
				await this.tree.setInput(remoteGroups);
				for (const g of remoteGroups) {
					await this.tree.expand(g);
				}
				return;
			}

			let repository = findProjectScmRepository(this.scmService, this.uriIdentityService, project.uri);
			if (!repository && project.uri.scheme === Schemas.file) {
				const key = this.uriIdentityService.extUri.getComparisonKey(project.uri);
				if (!this.triedGitOpen.has(key)) {
					this.triedGitOpen.add(key);
					void this.extensionService.whenInstalledExtensionsRegistered().then(async () => {
						try {
							await this.commandService.executeCommand('git.openRepository', project.uri.fsPath);
						} catch {
							// Git extension may not be installed or folder may not be a repository.
						}
					});
				}
			}

			repository = findProjectScmRepository(this.scmService, this.uriIdentityService, project.uri);
			this.bindRepositoryListeners(repository);

			const groups: AdeChangeTreeItem[] = [];
			const letters = new Map<string, AdeChangeLetter>();
			let totalResources = 0;
			for (const group of repository?.provider.groups ?? []) {
				const resources = group.resources.filter(item => this.uriIdentityService.extUri.isEqualOrParent(item.sourceUri, project.uri));
				totalResources += resources.length;
				for (const resource of resources) {
					const key = resource.sourceUri.toString();
					if (!letters.has(key)) {
						letters.set(key, resolveAdeChangeLetter(resource));
					}
				}
				if (resources.length > 0 || !group.hideWhenEmpty) {
					groups.push({ kind: 'group', group, resources, projectUri: project.uri });
				}
			}

			if (totalResources === 0) {
				this.showEmpty(localize('adeNoChangesInProject', "No changes in {0}", project.name), true);
				await this.tree.setInput([]);
				return;
			}

			this.showTree();
			this.updateSummary(summarizeAdeChangeLetters(letters.values()));
			await this.tree.setInput(groups);
			for (const group of groups) {
				await this.tree.expand(group);
			}
		});
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.lastBodyHeight = height;
		this.lastBodyWidth = width;
		this.layoutTree();
	}

	override focus(): void {
		this.tree?.domFocus();
	}
}

interface IAdeFileTreeItem {
	readonly kind: 'file' | 'folder';
	readonly resource: URI;
	readonly projectUri: URI;
}

class AdeFilesTreeRenderer implements ITreeRenderer<IAdeFileTreeItem, FuzzyScore, IResourceLabel> {
	readonly templateId = 'ade-inspector-file';

	constructor(
		private readonly labels: ResourceLabels,
		private readonly configurationService: IConfigurationService,
	) { }

	renderTemplate(container: HTMLElement): IResourceLabel {
		return this.labels.create(container, { supportHighlights: true });
	}

	renderElement(node: ITreeNode<IAdeFileTreeItem, FuzzyScore>, _index: number, label: IResourceLabel): void {
		const fileDecorations = this.configurationService.getValue<{ colors: boolean; badges: boolean }>('explorer.decorations');
		label.setFile(node.element.resource, {
			fileKind: node.element.kind === 'folder' ? FileKind.FOLDER : FileKind.FILE,
			hidePath: true,
			fileDecorations,
			extraClasses: ['explorer-item'],
		});
	}

	disposeTemplate(label: IResourceLabel): void {
		label.dispose();
	}
}

export class AdeFilesView extends ViewPane {
	private tree: WorkbenchAsyncDataTree<URI, IAdeFileTreeItem, FuzzyScore> | undefined;
	private treeContainer: HTMLElement | undefined;
	private emptyContainer: HTMLElement | undefined;
	private emptyActions: HTMLElement | undefined;
	private readonly watchers = this._register(new DisposableMap<string, DisposableStore>());
	private readonly dirItemCache = new Map<string, IAdeFileTreeItem>();
	private readonly pendingRefreshDirs = new Set<string>();
	private dirRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly refreshQueue = new Sequencer();
	private readonly fileActions: AdeFileActions;
	private readonly commandService: ICommandService | undefined;
	private readonly editorService: IEditorService | undefined;
	private currentProjectKey: string | undefined;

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
		@IProjectNavigationService private readonly projectNavigation: IProjectNavigationService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
		@IAdeEditorService private readonly adeEditors: IAdeEditorService,
		@IFileService private readonly fileService: IFileService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.fileActions = instantiationService.createInstance(AdeFileActions);
		[this.commandService, this.editorService] = instantiationService.invokeFunction(accessor => {
			let cmd: ICommandService | undefined;
			let editors: IEditorService | undefined;
			try { cmd = accessor.get(ICommandService); } catch { cmd = undefined; }
			try { editors = accessor.get(IEditorService); } catch { editors = undefined; }
			return [cmd, editors] as const;
		});

		const syncActiveProjectIfChanged = () => {
			const next = this.getActiveProject();
			const nextKey = next ? this.uriIdentityService.extUri.getComparisonKey(next.uri) : undefined;
			if (
				next
				&& nextKey === this.currentProjectKey
				&& this.tree?.getInput()
				&& this.uriIdentityService.extUri.isEqual(this.tree.getInput(), next.uri)
			) {
				this.updateTitleDescription(next.name);
				return;
			}
			void this.refresh();
		};

		this._register(Event.any(
			projectNavigation.onDidChangeProject,
			projectNavigation.onDidChangeSelectedProject,
			this.editorService?.onDidActiveEditorChange ?? Event.None,
		)(() => {
			syncActiveProjectIfChanged();
		}));
		this._register(adeProjects.onDidChange(kind => {
			if (kind === 'selection' || kind === 'order') {
				syncActiveProjectIfChanged();
				return;
			}
			void this.refresh();
		}));

		this._register({
			dispose: () => {
				if (this.dirRefreshTimer) {
					clearTimeout(this.dirRefreshTimer);
					this.dirRefreshTimer = undefined;
				}
			},
		});
		this._register(fileService.onDidFilesChange(e => {
			const active = this.getActiveProject();
			if (!active || !e.affects(active.uri)) {
				return;
			}
			const affectedDirs: URI[] = [];
			for (const change of e.rawAdded) {
				affectedDirs.push(dirname(change));
			}
			for (const change of e.rawDeleted) {
				affectedDirs.push(dirname(change));
			}
			for (const change of e.rawUpdated) {
				affectedDirs.push(change);
				affectedDirs.push(dirname(change));
			}
			this.scheduleTargetedRefresh(affectedDirs.length > 0 ? affectedDirs : [active.uri]);
		}));

		this._register(configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('explorer.decorations')) {
				void this.refresh();
			}
		}));
	}

	private getActiveProject(): IAdeProject | undefined {
		return resolveInspectorActiveProject(this.adeEditors, this.adeProjects, this.projectNavigation);
	}

	get activeProjectUri(): URI | undefined {
		return this.getActiveProject()?.uri;
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		container.classList.add('ade-inspector-view-body');
		this.emptyContainer = append(container, $('.ade-inspector-empty.ade-files-empty'));
		this.emptyActions = this.renderFilesEmptyActions(container);
		const treeContainer = this.treeContainer = append(container, $('.ade-files-tree.explorer-folders-view'));
		this._register(createFileIconThemableTreeContainerScope(treeContainer, this.themeService));
		const labels = this._register(this.instantiationService.createInstance(ResourceLabels, { onDidChangeVisibility: this.onDidChangeBodyVisibility }));

		const filesDnd: ITreeDragAndDrop<IAdeFileTreeItem> = {
			getDragURI: element => element.resource.toString(),
			getDragLabel: elements => elements.length === 1
				? basename(elements[0].resource)
				: localize('adeFilesDragMultiple', "{0} items", elements.length),
			onDragStart: (data, originalEvent) => {
				const raw = data.getData();
				const elements = Array.isArray(raw) ? raw as IAdeFileTreeItem[] : [];
				if (elements.length > 0) {
					this.instantiationService.invokeFunction(accessor => fillEditorsDragData(
						accessor,
						elements.map(el => ({ resource: el.resource, isDirectory: el.kind === 'folder' })),
						originalEvent,
					));
				}
			},
			onDragOver: (data: IDragAndDropData, targetElement: IAdeFileTreeItem | undefined): boolean | ITreeDragOverReaction => {
				if (!(data instanceof ElementsDragAndDropData)) {
					return false;
				}
				const dragged = data.elements as IAdeFileTreeItem[];
				if (!Array.isArray(dragged) || dragged.length === 0 || !dragged[0]?.resource) {
					return false;
				}
				const activeProject = this.getActiveProject();
				if (!activeProject) {
					return false;
				}
				const targetFolder = !targetElement
					? activeProject.uri
					: targetElement.kind === 'folder'
						? targetElement.resource
						: dirname(targetElement.resource);
				for (const item of dragged) {
					if (this.uriIdentityService.extUri.isEqualOrParent(targetFolder, item.resource)) {
						return false;
					}
					if (this.uriIdentityService.extUri.isEqual(dirname(item.resource), targetFolder)) {
						return false;
					}
				}
				return targetElement?.kind === 'folder'
					? TreeDragOverReactions.acceptBubbleDown(true)
					: TreeDragOverReactions.acceptBubbleUp();
			},
			drop: (data: IDragAndDropData, targetElement: IAdeFileTreeItem | undefined) => {
				if (!(data instanceof ElementsDragAndDropData)) {
					return;
				}
				const dragged = data.elements as IAdeFileTreeItem[];
				if (!Array.isArray(dragged) || dragged.length === 0 || !dragged[0]?.resource) {
					return;
				}
				const activeProject = this.getActiveProject();
				if (!activeProject) {
					return;
				}
				const targetFolder = !targetElement
					? activeProject.uri
					: targetElement.kind === 'folder'
						? targetElement.resource
						: dirname(targetElement.resource);
				const sourceUris = dragged.map(item => item.resource);
				const sourceParents = dragged.map(item => dirname(item.resource));
				void this.fileActions.moveResources(sourceUris, targetFolder, async () => {
					await this.refreshDirectories([...sourceParents, targetFolder]);
				});
			},
			dispose: () => { },
		};

		const tree = this.tree = this._register(this.instantiationService.createInstance(
			WorkbenchAsyncDataTree<URI, IAdeFileTreeItem, FuzzyScore>,
			'AdeFiles',
			treeContainer,
			{ getHeight: () => 22, getTemplateId: () => 'ade-inspector-file' },
			[new AdeFilesTreeRenderer(labels, this.configurationService)],
			{
				hasChildren: element => URI.isUri(element) || element.kind === 'folder',
				getChildren: element => this.getChildren(element),
			},
			{
				identityProvider: { getId: item => item.resource.toString() },
				accessibilityProvider: {
					getWidgetAriaLabel: () => localize('adeFilesAria', "Project Files"),
					getAriaLabel: item => basename(item.resource),
				},
				dnd: filesDnd,
				renderIndentGuides: RenderIndentGuides.Always,
				expandOnlyOnTwistieClick: false,
				indent: 12,
				multipleSelectionSupport: true,
			},
		));

		this._register(UndoCommand.addImplementation(110, 'ade-files', () => tree.isDOMFocused() ? this.fileActions.undo() : false));
		this._register(RedoCommand.addImplementation(110, 'ade-files', () => tree.isDOMFocused() ? this.fileActions.redo() : false));

		this._register(tree.onDidChangeCollapseState(event => {
			const element = event.node.element?.element;
			if (event.node.collapsed && element && !URI.isUri(element) && element.kind === 'folder') {
				this.pruneWatchers(element.resource);
			}
		}));

		this._register(tree.onDidOpen(event => {
			if (event.element?.kind === 'file') {
				void this.adeEditors.openFile(event.element.resource, event.element.projectUri, event.editorOptions);
			}
		}));

		this._register(tree.onContextMenu(event => {
			const project = this.getActiveProject();
			if (!project) {
				return;
			}
			const item = event.element;
			if (item) {
				tree.setFocus([item]);
			}
			const targetResource = item ? item.resource : project.uri;
			const isFolder = item ? item.kind === 'folder' : true;
			this.contextMenuService.showContextMenu({
				getAnchor: () => event.anchor,
				getActions: () => this.fileActions.getActions(targetResource, isFolder, project.uri, resource => this.refresh(resource)),
			});
		}));

		void this.refresh();
	}

	private renderFilesEmptyActions(container: HTMLElement): HTMLElement {
		const actions = append(container, $('.ade-inspector-empty-actions'));
		actions.hidden = true;
		const addAction = (icon: ThemeIcon, label: string, run: () => void) => {
			const btn = append(actions, $('button.ade-inspector-empty-action', { type: 'button' }));
			const ico = append(btn, $('span', { 'aria-hidden': 'true' }));
			ico.classList.add(...ThemeIcon.asClassNameArray(icon));
			append(btn, $('span', {}, label));
			this._register(addDisposableListener(btn, EventType.CLICK, run));
		};
		addAction(Codicon.folderOpened, localize('adeFilesAddProjectFolder', "Add Project Folder..."), () => {
			void this.commandService?.executeCommand('workbench.action.ade.addProjectFolder').catch(() => undefined);
		});
		addAction(Codicon.remote, localize('adeFilesManageCloudHosts', "Cloud Hosts..."), () => {
			void this.commandService?.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID).catch(() => undefined);
		});
		return actions;
	}

	/** Disposes the watchers of a collapsed folder and all of its descendants. */
	private pruneWatchers(folder: URI): void {
		const prefix = folder.toString();
		const descendantPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
		for (const key of [...this.watchers.keys()]) {
			if (key === prefix || key.startsWith(descendantPrefix)) {
				this.watchers.deleteAndDispose(key);
			}
		}
	}

	get watchedFolderCount(): number {
		return [...this.watchers.keys()].length;
	}

	private scheduleTargetedRefresh(dirs: readonly URI[]): void {
		for (const dir of dirs) {
			this.pendingRefreshDirs.add(dir.toString());
		}
		if (this.dirRefreshTimer) {
			clearTimeout(this.dirRefreshTimer);
		}
		this.dirRefreshTimer = setTimeout(() => {
			this.dirRefreshTimer = undefined;
			const toRefresh = [...this.pendingRefreshDirs].map(raw => URI.parse(raw));
			this.pendingRefreshDirs.clear();
			void this.refreshDirectories(toRefresh);
		}, 300);
	}

	private async refreshDirectories(dirs: readonly URI[]): Promise<void> {
		await this.refreshQueue.queue(async () => {
			const tree = this.tree;
			const active = this.getActiveProject();
			if (!tree || !active || !tree.getInput() || !this.uriIdentityService.extUri.isEqual(tree.getInput(), active.uri)) {
				return;
			}
			let needRootRefresh = false;
			const targeted = new Set<IAdeFileTreeItem>();
			for (const dir of dirs) {
				if (this.uriIdentityService.extUri.isEqual(dir, active.uri)) {
					needRootRefresh = true;
					break;
				}
				const cached = this.dirItemCache.get(dir.toString());
				if (cached && tree.hasNode(cached)) {
					targeted.add(cached);
				} else {
					const parentCached = this.dirItemCache.get(dirname(dir).toString());
					if (parentCached && tree.hasNode(parentCached)) {
						targeted.add(parentCached);
					} else {
						needRootRefresh = true;
					}
				}
			}
			if (needRootRefresh || targeted.size === 0) {
				await tree.updateChildren();
				return;
			}
			for (const dirItem of targeted) {
				if (tree.hasNode(dirItem)) {
					await tree.updateChildren(dirItem);
				}
			}
		});
	}

	private async getChildren(element: URI | IAdeFileTreeItem): Promise<IAdeFileTreeItem[]> {
		const resource = URI.isUri(element) ? element : element.resource;
		const projectUri = URI.isUri(element) ? element : element.projectUri;
		const key = resource.toString();
		if (!this.watchers.has(key)) {
			const store = new DisposableStore();
			this.watchers.set(key, store);
			const watcher = store.add(this.fileService.createWatcher(resource, { recursive: false, excludes: [] }));
			store.add(watcher.onDidChange(() => { this.scheduleTargetedRefresh([resource]); }));
		}
		try {
			const folder = await this.fileService.resolve(resource);
			const children = (folder.children ?? []).filter(child => child.name !== '.git' && child.name !== '.DS_Store');
			children.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
			const items = children.map(child => ({
				kind: child.isDirectory ? 'folder' as const : 'file' as const,
				resource: child.resource,
				projectUri,
			}));
			for (const item of items) {
				if (item.kind === 'folder') {
					this.dirItemCache.set(item.resource.toString(), item);
				}
			}
			return items;
		} catch {
			return [];
		}
	}

	async refresh(revealResource?: URI): Promise<void> {
		await this.refreshQueue.queue(async () => {
			if (!this.tree || !this.emptyContainer || !this.treeContainer) {
				return;
			}
			const project = this.getActiveProject();
			if (!project) {
				this.currentProjectKey = undefined;
				this.watchers.clearAndDisposeAll();
				this.emptyContainer.textContent = localize('adeSelectProjectForFiles', "Select a project to view files");
				this.emptyContainer.hidden = false;
				this.emptyContainer.classList.add('no-project');
				if (this.emptyActions) {
					this.emptyActions.hidden = false;
				}
				this.treeContainer.hidden = true;
				this.updateTitleDescription(undefined);
				return;
			}

			const nextKey = this.uriIdentityService.extUri.getComparisonKey(project.uri);
			if (this.currentProjectKey !== nextKey) {
				this.currentProjectKey = nextKey;
				this.watchers.clearAndDisposeAll();
				this.dirItemCache.clear();
				this.pendingRefreshDirs.clear();
			}

			this.emptyContainer.hidden = true;
			if (this.emptyActions) {
				this.emptyActions.hidden = true;
			}
			this.treeContainer.hidden = false;
			this.updateTitleDescription(project.name);
			if (this.tree.getInput() && this.uriIdentityService.extUri.isEqual(this.tree.getInput(), project.uri)) {
				await this.tree.updateChildren();
			} else {
				await this.tree.setInput(project.uri);
			}
			if (revealResource) {
				await this.revealResource(project.uri, revealResource);
			}
		});
	}

	private async revealResource(projectUri: URI, resource: URI): Promise<void> {
		const tree = this.tree;
		if (!tree) {
			return;
		}
		const rel = relativePath(projectUri, resource);
		if (!rel) {
			return;
		}
		const targets: URI[] = [];
		let cursor = projectUri;
		for (const segment of rel.split('/').filter(Boolean)) {
			cursor = joinPath(cursor, segment);
			targets.push(cursor);
		}
		let children = tree.getNode().children;
		for (const target of targets) {
			const match = children.find(node => !URI.isUri(node.element) && this.uriIdentityService.extUri.isEqual(node.element.resource, target))?.element;
			if (!match || URI.isUri(match)) {
				return;
			}
			if (this.uriIdentityService.extUri.isEqual(target, resource)) {
				tree.setSelection([match]);
				tree.setFocus([match]);
				tree.reveal(match);
				return;
			}
			await tree.expand(match);
			children = tree.getNode(match).children;
		}
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.tree?.layout(height, width);
	}

	override focus(): void {
		this.tree?.domFocus();
	}
}
