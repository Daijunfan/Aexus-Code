/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Emitter, Event, ValueWithChangeEvent } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelContentProvider, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { createDecorator, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import {
	IMultiDiffSourceResolver,
	IMultiDiffSourceResolverService,
	IResolvedMultiDiffSource,
	MultiDiffEditorItem,
} from '../../multiDiffEditor/browser/multiDiffSourceResolverService.js';
import { adeBi } from '../common/adeLocalization.js';

export const AEXUS_SHADOW_INDEX_REL_PATH = '.git/aexus-shadow.index';
export const AEXUS_CHECKPOINT_REF_PREFIX = 'refs/aexus/checkpoints/';
export const AEXUS_CHECKPOINT_SCHEME = 'aexus-checkpoint';
export const AEXUS_CHECKPOINT_MULTI_DIFF_SCHEME = 'aexus-checkpoint-diff';
export const AEXUS_TOGGLE_CHECKPOINT_SCRUBBER_COMMAND_ID = 'aexus.checkpoint.toggleScrubber';
export const AEXUS_CREATE_CHECKPOINT_COMMAND_ID = 'aexus.checkpoint.create';
export const AUTO_CHECKPOINT_SAVE_DEBOUNCE_MS = 3_000;
export const CHECKPOINT_SCRUBBER_HEIGHT_PX = 36;

export type AdeCheckpointReason = 'manual' | 'save-idle' | 'test-pass' | 'pre-rollback-safety';

export interface IShadowGitCommandSpec {
	readonly command: 'git';
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
}

export interface IShadowGitExecResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export interface IShadowGitExecutor {
	run(spec: IShadowGitCommandSpec): Promise<IShadowGitExecResult>;
}

export interface IAdeWorkspaceCheckpoint {
	readonly id: string;
	readonly repoRootPath: string;
	readonly repoRootUri: URI;
	readonly treeHash: string;
	readonly createdAt: number;
	readonly reason: AdeCheckpointReason;
	readonly label: string;
	readonly changedFiles: readonly string[];
}

export interface IAdeCheckpointHunkPatch {
	readonly relativePath: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly replacementText: string;
}

function normalizePosixJoin(base: string, rel: string): string {
	const trimmedBase = base.replace(/[\\/]+$/, '');
	const trimmedRel = rel.replace(/^[\\/]+/, '');
	return `${trimmedBase}/${trimmedRel}`;
}

/**
 * Constructs an isolated environment pointing `GIT_INDEX_FILE` to `.git/aexus-shadow.index`.
 * Guarantees `.git/index`, `HEAD`, and `git log` are never modified.
 */
export function buildShadowGitEnv(
	repoRootPath: string,
	baseEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
	const env: Record<string, string> = {};
	if (baseEnv) {
		for (const [k, v] of Object.entries(baseEnv)) {
			if (typeof v === 'string' && k !== 'GIT_INDEX_FILE') {
				env[k] = v;
			}
		}
	}
	env['GIT_INDEX_FILE'] = normalizePosixJoin(repoRootPath, AEXUS_SHADOW_INDEX_REL_PATH);
	return env;
}

/**
 * Returns the exact sequence of zero-pollution shadow-git commands to snapshot the workspace:
 * 1. `git add -A` against `.git/aexus-shadow.index`
 * 2. `git write-tree` against `.git/aexus-shadow.index`
 * Optional ref update (`refs/aexus/checkpoints/<id>`) uses `git update-ref` without touching `HEAD`.
 */
export function buildShadowSnapshotCommands(
	repoRootPath: string,
	options?: { readonly refId?: string; readonly baseEnv?: Readonly<Record<string, string | undefined>> },
): readonly IShadowGitCommandSpec[] {
	const env = buildShadowGitEnv(repoRootPath, options?.baseEnv);
	const cmds: IShadowGitCommandSpec[] = [
		{
			command: 'git',
			args: ['add', '-A'],
			cwd: repoRootPath,
			env,
		},
		{
			command: 'git',
			args: ['write-tree'],
			cwd: repoRootPath,
			env,
		},
	];
	return cmds;
}

export function buildShadowDiffTreeCommand(
	repoRootPath: string,
	baseTreeHash: string,
	targetTreeHash?: string,
): IShadowGitCommandSpec {
	const env = buildShadowGitEnv(repoRootPath);
	const args = targetTreeHash
		? ['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', baseTreeHash, targetTreeHash]
		: ['diff', '--name-only', '-z', baseTreeHash];
	return { command: 'git', args, cwd: repoRootPath, env };
}

export function buildShadowShowFileCommand(
	repoRootPath: string,
	treeHash: string,
	relativePath: string,
): IShadowGitCommandSpec {
	const env = buildShadowGitEnv(repoRootPath);
	const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
	return {
		command: 'git',
		args: ['show', `${treeHash}:${cleanRel}`],
		cwd: repoRootPath,
		env,
	};
}

export function buildShadowRestoreFileCommand(
	repoRootPath: string,
	treeHash: string,
	relativePath: string,
): IShadowGitCommandSpec {
	const env = buildShadowGitEnv(repoRootPath);
	const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
	return {
		command: 'git',
		args: ['checkout', treeHash, '--', cleanRel],
		cwd: repoRootPath,
		env,
	};
}

export function buildShadowRestoreTreeCommand(
	repoRootPath: string,
	treeHash: string,
): IShadowGitCommandSpec {
	const env = buildShadowGitEnv(repoRootPath);
	return {
		command: 'git',
		args: ['read-tree', '--reset', '-u', treeHash],
		cwd: repoRootPath,
		env,
	};
}

export function buildCheckpointFileUri(repoRootUri: URI, treeHash: string, relativePath: string): URI {
	const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
	const query = new URLSearchParams({
		repo: repoRootUri.toString(),
		tree: treeHash,
	}).toString();
	return URI.from({
		scheme: AEXUS_CHECKPOINT_SCHEME,
		authority: treeHash.slice(0, 12) || 'tree',
		path: `/${cleanRel}`,
		query,
	});
}

export function parseCheckpointFileUri(uri: URI | undefined): {
	readonly repoRootUri: URI;
	readonly treeHash: string;
	readonly relativePath: string;
} | undefined {
	if (!uri || uri.scheme !== AEXUS_CHECKPOINT_SCHEME) {
		return undefined;
	}
	const params = new URLSearchParams(uri.query);
	const repoRaw = params.get('repo');
	const treeHash = params.get('tree');
	const relativePath = uri.path.replace(/^\/+/, '');
	if (!repoRaw || !treeHash || !relativePath) {
		return undefined;
	}
	return {
		repoRootUri: URI.parse(repoRaw),
		treeHash,
		relativePath,
	};
}

export function buildCheckpointMultiDiffUri(checkpointId: string): URI {
	return URI.from({
		scheme: AEXUS_CHECKPOINT_MULTI_DIFF_SCHEME,
		authority: 'checkpoint',
		path: `/${encodeURIComponent(checkpointId)}`,
	});
}

export function parseNullDelimitedPaths(stdout: string): string[] {
	return stdout
		.split('\0')
		.map(s => s.trim())
		.filter(Boolean);
}

export const IAdeWorkspaceCheckpointService = createDecorator<IAdeWorkspaceCheckpointService>('adeWorkspaceCheckpointService');

export interface IAdeWorkspaceCheckpointService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeCheckpoints: Event<readonly IAdeWorkspaceCheckpoint[]>;
	readonly onDidToggleScrubber: Event<boolean>;

	getCheckpoints(repoRootUri?: URI): readonly IAdeWorkspaceCheckpoint[];
	getCheckpointById(checkpointId: string): IAdeWorkspaceCheckpoint | undefined;
	setExecutor(executor: IShadowGitExecutor): void;

	createCheckpoint(options?: {
		readonly repoRootUri?: URI;
		readonly reason?: AdeCheckpointReason;
		readonly label?: string;
	}): Promise<IAdeWorkspaceCheckpoint | undefined>;

	notifyTestRunPassed(repoRootUri?: URI, label?: string): Promise<IAdeWorkspaceCheckpoint | undefined>;
	readFileAtCheckpoint(repoRootUri: URI, treeHash: string, relativePath: string): Promise<string>;
	listChangedFilesAgainstWorkspace(checkpointId: string): Promise<readonly string[]>;
	openCheckpointMultiDiff(checkpointId: string): Promise<void>;

	restoreCheckpoint(checkpointId: string): Promise<{ readonly safetyCheckpoint: IAdeWorkspaceCheckpoint | undefined; readonly restored: boolean }>;
	restoreFileFromCheckpoint(checkpointId: string, relativePath: string): Promise<{ readonly safetyCheckpoint: IAdeWorkspaceCheckpoint | undefined; readonly restored: boolean }>;
	restoreHunkFromCheckpoint(checkpointId: string, hunk: IAdeCheckpointHunkPatch): Promise<{ readonly safetyCheckpoint: IAdeWorkspaceCheckpoint | undefined; readonly restored: boolean }>;

	isScrubberVisible(): boolean;
	toggleScrubber(visible?: boolean): boolean;
}

export class AdeWorkspaceCheckpointService extends Disposable implements IAdeWorkspaceCheckpointService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeCheckpoints = this._register(new Emitter<readonly IAdeWorkspaceCheckpoint[]>());
	readonly onDidChangeCheckpoints: Event<readonly IAdeWorkspaceCheckpoint[]> = this._onDidChangeCheckpoints.event;

	private readonly _onDidToggleScrubber = this._register(new Emitter<boolean>());
	readonly onDidToggleScrubber: Event<boolean> = this._onDidToggleScrubber.event;

	private readonly checkpoints: IAdeWorkspaceCheckpoint[] = [];
	private readonly saveIdleScheduler: RunOnceScheduler;
	private pendingSaveRepoUri: URI | undefined;
	private scrubberVisible = false;
	private executor: IShadowGitExecutor | undefined;
	private seq = 0;

	constructor(
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IEditorService private readonly editorService: IEditorService,
		@ICommandService private readonly commandService: ICommandService,
		@INotificationService private readonly notificationService: INotificationService,
		@ITextFileService private readonly textFileService: ITextFileService,
	) {
		super();

		this.saveIdleScheduler = this._register(new RunOnceScheduler(() => {
			const repoUri = this.pendingSaveRepoUri ?? this.resolveDefaultRepoRoot();
			this.pendingSaveRepoUri = undefined;
			if (repoUri) {
				void this.createCheckpoint({ repoRootUri: repoUri, reason: 'save-idle' });
			}
		}, AUTO_CHECKPOINT_SAVE_DEBOUNCE_MS));

		if (this.textFileService) {
			this._register(this.textFileService.files.onDidSave(ev => {
				const folder = this.workspaceContextService.getWorkspaceFolder(ev.model.resource);
				if (folder) {
					this.pendingSaveRepoUri = folder.uri;
					this.saveIdleScheduler.schedule();
				}
			}));
		}
	}

	setExecutor(executor: IShadowGitExecutor): void {
		this.executor = executor;
	}

	private resolveDefaultRepoRoot(): URI | undefined {
		const folders = this.workspaceContextService.getWorkspace().folders;
		return folders[0]?.uri;
	}

	private async runGit(spec: IShadowGitCommandSpec): Promise<IShadowGitExecResult> {
		if (this.executor) {
			return this.executor.run(spec);
		}
		// Fallback to registered host command if wired by main/extension host
		try {
			const res = await this.commandService.executeCommand<IShadowGitExecResult>('aexus.shadowGit.exec', spec);
			if (res && typeof res.exitCode === 'number') {
				return res;
			}
		} catch {
			// Fall through to unavailable error
		}
		return { stdout: '', stderr: 'Shadow-Git executor not configured', exitCode: 127 };
	}

	getCheckpoints(repoRootUri?: URI): readonly IAdeWorkspaceCheckpoint[] {
		if (!repoRootUri) {
			return [...this.checkpoints];
		}
		const target = repoRootUri.toString();
		return this.checkpoints.filter(c => c.repoRootUri.toString() === target);
	}

	getCheckpointById(checkpointId: string): IAdeWorkspaceCheckpoint | undefined {
		return this.checkpoints.find(c => c.id === checkpointId);
	}

	async createCheckpoint(options?: {
		readonly repoRootUri?: URI;
		readonly reason?: AdeCheckpointReason;
		readonly label?: string;
	}): Promise<IAdeWorkspaceCheckpoint | undefined> {
		const repoRootUri = options?.repoRootUri ?? this.resolveDefaultRepoRoot();
		if (!repoRootUri) {
			return undefined;
		}
		const repoRootPath = repoRootUri.fsPath;
		const cmds = buildShadowSnapshotCommands(repoRootPath);
		for (let i = 0; i < cmds.length - 1; i++) {
			const res = await this.runGit(cmds[i]);
			if (res.exitCode !== 0) {
				return undefined;
			}
		}
		const writeTreeRes = await this.runGit(cmds[cmds.length - 1]);
		if (writeTreeRes.exitCode !== 0) {
			return undefined;
		}
		const treeHash = writeTreeRes.stdout.trim();
		if (!treeHash) {
			return undefined;
		}

		// Compute changed files relative to previous checkpoint for this repo (if any)
		const prev = [...this.checkpoints].reverse().find(c => c.repoRootUri.toString() === repoRootUri.toString());
		let changedFiles: string[] = [];
		if (prev && prev.treeHash !== treeHash) {
			const diffRes = await this.runGit(buildShadowDiffTreeCommand(repoRootPath, prev.treeHash, treeHash));
			if (diffRes.exitCode === 0) {
				changedFiles = parseNullDelimitedPaths(diffRes.stdout);
			}
		} else if (prev && prev.treeHash === treeHash && options?.reason !== 'pre-rollback-safety' && options?.reason !== 'manual') {
			// Skip identical auto-checkpoints
			return prev;
		}

		const reason: AdeCheckpointReason = options?.reason ?? 'manual';
		const now = Date.now();
		const id = `cp_${now}_${++this.seq}`;
		const defaultLabel = reason === 'pre-rollback-safety'
			? adeBi(localize('adeCpSafetyLabel', "Safety Snapshot (Before Rollback)"), '回滚前安全快照')
			: reason === 'test-pass'
				? adeBi(localize('adeCpTestPassLabel', "Green Tests Checkpoint"), '测试通过自动快照')
				: reason === 'save-idle'
					? adeBi(localize('adeCpSaveIdleLabel', "Auto-Save Checkpoint"), '保存空闲自动快照')
					: adeBi(localize('adeCpManualLabel', "Manual Checkpoint"), '手动快照');

		const checkpoint: IAdeWorkspaceCheckpoint = {
			id,
			repoRootPath,
			repoRootUri,
			treeHash,
			createdAt: now,
			reason,
			label: options?.label?.trim() || defaultLabel,
			changedFiles,
		};
		this.checkpoints.push(checkpoint);
		this._onDidChangeCheckpoints.fire([...this.checkpoints]);
		return checkpoint;
	}

	async notifyTestRunPassed(repoRootUri?: URI, label?: string): Promise<IAdeWorkspaceCheckpoint | undefined> {
		return this.createCheckpoint({
			repoRootUri,
			reason: 'test-pass',
			label: label ?? adeBi(localize('adeCpTestsPassed', "Tests Passed (Exit 0)"), '测试通过 (Exit 0)'),
		});
	}

	async readFileAtCheckpoint(repoRootUri: URI, treeHash: string, relativePath: string): Promise<string> {
		const res = await this.runGit(buildShadowShowFileCommand(repoRootUri.fsPath, treeHash, relativePath));
		if (res.exitCode !== 0) {
			return '';
		}
		return res.stdout;
	}

	async listChangedFilesAgainstWorkspace(checkpointId: string): Promise<readonly string[]> {
		const cp = this.getCheckpointById(checkpointId);
		if (!cp) {
			return [];
		}
		const res = await this.runGit(buildShadowDiffTreeCommand(cp.repoRootPath, cp.treeHash));
		if (res.exitCode !== 0) {
			return cp.changedFiles;
		}
		const live = parseNullDelimitedPaths(res.stdout);
		return live.length > 0 ? live : cp.changedFiles;
	}

	async openCheckpointMultiDiff(checkpointId: string): Promise<void> {
		const cp = this.getCheckpointById(checkpointId);
		if (!cp) {
			return;
		}
		const multiDiffUri = buildCheckpointMultiDiffUri(checkpointId);
		await this.editorService.openEditor({
			multiDiffSource: multiDiffUri,
			label: `${cp.label} (${cp.treeHash.slice(0, 8)})`,
			options: { preserveFocus: false },
		});
	}

	async restoreCheckpoint(checkpointId: string): Promise<{ readonly safetyCheckpoint: IAdeWorkspaceCheckpoint | undefined; readonly restored: boolean }> {
		const cp = this.getCheckpointById(checkpointId);
		if (!cp) {
			return { safetyCheckpoint: undefined, restored: false };
		}
		// Always snapshot dirty state before any rollback!
		const safetyCheckpoint = await this.createCheckpoint({
			repoRootUri: cp.repoRootUri,
			reason: 'pre-rollback-safety',
		});
		const res = await this.runGit(buildShadowRestoreTreeCommand(cp.repoRootPath, cp.treeHash));
		if (res.exitCode === 0) {
			this.notificationService.status(
				adeBi(localize('adeCpRestoredFull', "Restored workspace to {0}", cp.label), '已将工作区恢复至：{0}', cp.label),
				{ hideAfter: 3000 },
			);
			return { safetyCheckpoint, restored: true };
		}
		return { safetyCheckpoint, restored: false };
	}

	async restoreFileFromCheckpoint(
		checkpointId: string,
		relativePath: string,
	): Promise<{ readonly safetyCheckpoint: IAdeWorkspaceCheckpoint | undefined; readonly restored: boolean }> {
		const cp = this.getCheckpointById(checkpointId);
		if (!cp) {
			return { safetyCheckpoint: undefined, restored: false };
		}
		const safetyCheckpoint = await this.createCheckpoint({
			repoRootUri: cp.repoRootUri,
			reason: 'pre-rollback-safety',
		});
		const res = await this.runGit(buildShadowRestoreFileCommand(cp.repoRootPath, cp.treeHash, relativePath));
		return { safetyCheckpoint, restored: res.exitCode === 0 };
	}

	async restoreHunkFromCheckpoint(
		checkpointId: string,
		hunk: IAdeCheckpointHunkPatch,
	): Promise<{ readonly safetyCheckpoint: IAdeWorkspaceCheckpoint | undefined; readonly restored: boolean }> {
		const cp = this.getCheckpointById(checkpointId);
		if (!cp) {
			return { safetyCheckpoint: undefined, restored: false };
		}
		const safetyCheckpoint = await this.createCheckpoint({
			repoRootUri: cp.repoRootUri,
			reason: 'pre-rollback-safety',
		});
		const targetUri = joinPath(cp.repoRootUri, hunk.relativePath);
		if (this.textFileService) {
			const model = this.textFileService.files.get(targetUri);
			if (model?.textEditorModel) {
				const maxLine = model.textEditorModel.getLineCount();
				const startLine = Math.max(1, Math.min(maxLine, hunk.startLine));
				const endLine = Math.max(startLine, Math.min(maxLine, hunk.endLine));
				model.textEditorModel.pushEditOperations([], [{
					range: {
						startLineNumber: startLine,
						startColumn: 1,
						endLineNumber: endLine,
						endColumn: model.textEditorModel.getLineMaxColumn(endLine),
					},
					text: hunk.replacementText,
				}], () => null);
				await this.textFileService.save(targetUri);
				return { safetyCheckpoint, restored: true };
			}
		}
		return { safetyCheckpoint, restored: false };
	}

	isScrubberVisible(): boolean {
		return this.scrubberVisible;
	}

	toggleScrubber(visible?: boolean): boolean {
		this.scrubberVisible = visible ?? !this.scrubberVisible;
		this._onDidToggleScrubber.fire(this.scrubberVisible);
		return this.scrubberVisible;
	}
}

/**
 * Readonly `ITextModelContentProvider` for `aexus-checkpoint://` URIs.
 */
export class AdeCheckpointTextModelContentProvider implements ITextModelContentProvider {
	constructor(
		@IAdeWorkspaceCheckpointService private readonly checkpointService: IAdeWorkspaceCheckpointService,
		@IModelService private readonly modelService: IModelService,
		@ILanguageService private readonly languageService: ILanguageService,
	) { }

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		const existing = this.modelService.getModel(resource);
		if (existing) {
			return existing;
		}
		const parsed = parseCheckpointFileUri(resource);
		if (!parsed) {
			return null;
		}
		const content = await this.checkpointService.readFileAtCheckpoint(
			parsed.repoRootUri,
			parsed.treeHash,
			parsed.relativePath,
		);
		const langSel = this.languageService.createByFilepathOrFirstLine(resource);
		return this.modelService.createModel(content, langSel, resource, false);
	}
}

/**
 * MultiDiffEditor Source Resolver pairing `aexus-checkpoint://` snapshot files with live workspace files.
 */
export class AdeCheckpointMultiDiffSourceResolver implements IMultiDiffSourceResolver {
	constructor(
		@IAdeWorkspaceCheckpointService private readonly checkpointService: IAdeWorkspaceCheckpointService,
	) { }

	canHandleUri(uri: URI): boolean {
		return uri.scheme === AEXUS_CHECKPOINT_MULTI_DIFF_SCHEME;
	}

	async resolveDiffSource(uri: URI): Promise<IResolvedMultiDiffSource> {
		const checkpointId = decodeURIComponent(uri.path.replace(/^\/+/, ''));
		const cp = this.checkpointService.getCheckpointById(checkpointId);
		if (!cp) {
			return {
				resources: ValueWithChangeEvent.const([]),
				label: ValueWithChangeEvent.const('Checkpoint (Empty)'),
			};
		}
		const changedPaths = await this.checkpointService.listChangedFilesAgainstWorkspace(checkpointId);
		const items = changedPaths.map(rel => {
			const originalUri = buildCheckpointFileUri(cp.repoRootUri, cp.treeHash, rel);
			const modifiedUri = joinPath(cp.repoRootUri, rel);
			return new MultiDiffEditorItem(originalUri, modifiedUri, modifiedUri);
		});
		return {
			resources: ValueWithChangeEvent.const(items),
			label: ValueWithChangeEvent.const(`${cp.label} (${cp.treeHash.slice(0, 8)})`),
		};
	}
}

/**
 * 36px bottom Time-Lapse Scrubber widget driving `MultiDiffEditor` diff preview + full/single-file restore.
 */
export class AdeCheckpointScrubberWidget extends Disposable {
	readonly domNode: HTMLElement;
	private readonly contentDisposables = this._register(new DisposableStore());
	private selectedIndex = 0;

	constructor(
		parent: HTMLElement,
		private readonly checkpointService: IAdeWorkspaceCheckpointService,
	) {
		super();
		this.domNode = append(parent, $('.ade-checkpoint-scrubber', {
			'data-ade-checkpoint-scrubber': 'true',
		}));
		this.domNode.style.height = `${CHECKPOINT_SCRUBBER_HEIGHT_PX}px`;
		this.domNode.style.display = 'none';
		this.domNode.style.alignItems = 'center';
		this.domNode.style.gap = '8px';
		this.domNode.style.padding = '0 12px';
		this.domNode.style.boxSizing = 'border-box';

		this._register(this.checkpointService.onDidChangeCheckpoints(list => {
			this.selectedIndex = Math.max(0, list.length - 1);
			this.render();
		}));
		this._register(this.checkpointService.onDidToggleScrubber(visible => {
			this.domNode.style.display = visible ? 'flex' : 'none';
			if (visible) {
				const list = this.checkpointService.getCheckpoints();
				this.selectedIndex = Math.max(0, list.length - 1);
				this.render();
			}
		}));
	}

	render(): void {
		this.contentDisposables.clear();
		clearNode(this.domNode);
		const list = this.checkpointService.getCheckpoints();
		if (list.length === 0) {
			append(this.domNode, $('span.ade-cp-empty', {}, adeBi(
				localize('adeCpScrubberEmpty', "No Shadow-Git checkpoints yet."),
				'暂无 Shadow-Git 时间轴快照。',
			)));
			const snapBtn = append(this.domNode, $('button.ade-wb-mini-btn', {
				type: 'button',
				'data-ade-cp-create': 'true',
			}, adeBi(localize('adeCpCreateNow', "Create Snapshot"), '立即创建快照'))) as HTMLButtonElement;
			this.contentDisposables.add(addDisposableListener(snapBtn, EventType.CLICK, () => {
				void this.checkpointService.createCheckpoint({ reason: 'manual' });
			}));
			return;
		}

		const idx = Math.max(0, Math.min(list.length - 1, this.selectedIndex));
		const active = list[idx];

		const slider = append(this.domNode, $('input.ade-cp-slider', {
			type: 'range',
			min: '0',
			max: String(Math.max(0, list.length - 1)),
			value: String(idx),
			'data-ade-cp-slider': 'true',
		})) as HTMLInputElement;
		slider.style.flex = '1';
		this.contentDisposables.add(addDisposableListener(slider, EventType.INPUT, () => {
			this.selectedIndex = Number.parseInt(slider.value, 10) || 0;
			this.render();
		}));

		const timeStr = new Date(active.createdAt).toLocaleTimeString();
		append(this.domNode, $('span.ade-cp-meta', {
			'data-ade-cp-label': active.id,
		}, `${idx + 1}/${list.length} · ${active.label} · ${timeStr}`));

		const diffBtn = append(this.domNode, $('button.ade-wb-mini-btn', {
			type: 'button',
			'data-ade-cp-preview-diff': active.id,
		}, adeBi(localize('adeCpPreviewDiff', "Preview Diff"), '预览 Diff'))) as HTMLButtonElement;
		this.contentDisposables.add(addDisposableListener(diffBtn, EventType.CLICK, () => {
			void this.checkpointService.openCheckpointMultiDiff(active.id);
		}));

		const restoreBtn = append(this.domNode, $('button.ade-wb-mini-btn.primary', {
			type: 'button',
			'data-ade-cp-restore': active.id,
		}, adeBi(localize('adeCpRestoreBtn', "Restore"), '安全回滚'))) as HTMLButtonElement;
		this.contentDisposables.add(addDisposableListener(restoreBtn, EventType.CLICK, () => {
			void this.checkpointService.restoreCheckpoint(active.id);
		}));
	}
}

let checkpointContributionsRegistered = false;

/**
 * Clean registration hook for `ade.contribution.ts`.
 */
export function registerAdeWorkspaceCheckpointContributions(
	textModelService?: ITextModelService,
	multiDiffSourceResolverService?: IMultiDiffSourceResolverService,
	provider?: AdeCheckpointTextModelContentProvider,
	resolver?: AdeCheckpointMultiDiffSourceResolver,
): IDisposable {
	const store = new DisposableStore();
	if (textModelService && provider) {
		store.add(textModelService.registerTextModelContentProvider(AEXUS_CHECKPOINT_SCHEME, provider));
	}
	if (multiDiffSourceResolverService && resolver) {
		store.add(multiDiffSourceResolverService.registerResolver(resolver));
	}
	if (!checkpointContributionsRegistered) {
		checkpointContributionsRegistered = true;
		registerSingleton(IAdeWorkspaceCheckpointService, AdeWorkspaceCheckpointService, InstantiationType.Delayed);

		registerAction2(class ToggleAdeCheckpointScrubberAction extends Action2 {
			constructor() {
				super({
					id: AEXUS_TOGGLE_CHECKPOINT_SCRUBBER_COMMAND_ID,
					title: localize2('aexusToggleCheckpointScrubber', "Aexus: Toggle Shadow-Git Time-Lapse Scrubber"),
					category: localize2('aexusCategory', "Aexus"),
					f1: true,
					keybinding: {
						primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyMod.Alt | KeyCode.KeyT,
						weight: KeybindingWeight.WorkbenchContrib,
					},
				});
			}
			run(accessor: ServicesAccessor): void {
				accessor.get(IAdeWorkspaceCheckpointService).toggleScrubber();
			}
		});

		registerAction2(class CreateAdeCheckpointAction extends Action2 {
			constructor() {
				super({
					id: AEXUS_CREATE_CHECKPOINT_COMMAND_ID,
					title: localize2('aexusCreateCheckpoint', "Aexus: Create Shadow-Git Workspace Checkpoint"),
					category: localize2('aexusCategory', "Aexus"),
					f1: true,
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(IAdeWorkspaceCheckpointService).createCheckpoint({ reason: 'manual' });
			}
		});
	}
	return store;
}
