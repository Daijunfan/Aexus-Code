/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Limiter } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isLinux, isMacintosh, isWindows } from '../../../../base/common/platform.js';
import { basename, dirname, joinPath, removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import {
	AEXUS_SSH_SCHEME,
	buildCloudProjectUri,
	IAdeCloudHostBackendService,
	isCloudProjectUri,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';

// ============================================================================
// Pure Data Structures & Constants
// ============================================================================

export type WorktreePlatform = 'darwin' | 'linux' | 'win32';
export type WorktreeDependencyStrategy = 'apfs-cow' | 'reflink-cow' | 'symlink' | 'copy';

export const DEFAULT_WORKTREE_DEPENDENCY_DIRS: readonly string[] = [
	'node_modules',
	'.venv',
	'venv',
	'target',
];

export const DEFAULT_WORKTREE_ENV_FILES: readonly string[] = [
	'.env',
	'.env.local',
	'.env.development',
	'.env.development.local',
	'.env.test',
];

export const DEFAULT_WORKTREE_BASE_PORTS: Readonly<Record<string, number>> = {
	PORT: 3000,
	VITE_PORT: 5173,
	API_PORT: 8000,
	BACKEND_PORT: 8080,
};

export const WORKTREE_METADATA_REL_PATH = '.aexus/worktree.json';
export const DEFAULT_PORT_OFFSET_STEP = 10;
const DISK_USAGE_CACHE_TTL_MS = 60_000;
const ACTIVE_POLL_INTERVAL_MS = 15_000;

export interface IParsedGitWorktree {
	readonly path: string;
	readonly head?: string;
	readonly branch?: string;
	readonly detached: boolean;
	readonly bare: boolean;
	readonly locked: boolean;
	readonly lockedReason?: string;
	readonly prunable: boolean;
	readonly prunableReason?: string;
	readonly isMain: boolean;
}

export interface IWorktreePortAllocation {
	readonly slot: number;
	readonly offset: number;
	readonly ports: Readonly<Record<string, number>>;
}

export interface IAexusWorktreeMetadata {
	readonly version: 1;
	readonly branch: string;
	readonly mainRepoUri: string;
	readonly worktreeUri: string;
	readonly slot: number;
	readonly portOffset: number;
	readonly ports: Readonly<Record<string, number>>;
	readonly dependencyStrategy: WorktreeDependencyStrategy;
	readonly createdAt: number;
}

export interface IAexusWorktreeEntry {
	readonly uri: URI;
	readonly mainRepoUri: URI;
	readonly name: string;
	readonly branch: string;
	readonly head?: string;
	readonly detached: boolean;
	readonly isMain: boolean;
	readonly isRemote: boolean;
	readonly isExternal: boolean;
	readonly locked: boolean;
	readonly prunable: boolean;
	readonly missing: boolean;
	readonly portOffset?: number;
	readonly ports?: Readonly<Record<string, number>>;
	readonly dependencyStrategy?: WorktreeDependencyStrategy;
	readonly diskUsageBytes?: number;
	readonly diskUsageLoading?: boolean;
}

export interface ICreateWorktreeOptions {
	readonly branch: string;
	readonly path?: string;
	readonly commitish?: string;
	readonly noTrack?: boolean;
	readonly waitForSetup?: boolean;
	readonly dependencyStrategy?: WorktreeDependencyStrategy;
	readonly dependencyDirs?: readonly string[];
	readonly copyEnvFiles?: boolean;
	readonly portStep?: number;
	readonly basePorts?: Readonly<Record<string, number>>;
}

export interface IMultiRepoWorktreeOptions {
	readonly branch: string;
	readonly commitish?: string;
	readonly waitForSetup?: boolean;
	readonly dependencyStrategy?: WorktreeDependencyStrategy;
	readonly copyEnvFiles?: boolean;
}

export interface IMultiRepoWorktreeResult {
	readonly branch: string;
	readonly created: readonly IAexusWorktreeEntry[];
	readonly failed: readonly { readonly repoUri: URI; readonly error: string }[];
}

export interface IWorktreePruneResult {
	readonly mainRepoUri: URI;
	readonly prunedUris: readonly URI[];
	readonly errors: readonly string[];
}

export interface IArenaCompareOptions {
	readonly leftPreviewUrl?: string;
	readonly rightPreviewUrl?: string;
	readonly openPreview?: boolean;
	readonly openMultiDiff?: boolean;
}

export interface IArenaCompareResult {
	readonly leftUri: URI;
	readonly rightUri: URI;
	readonly leftPreviewUrl?: string;
	readonly rightPreviewUrl?: string;
	readonly openedPreviews: boolean;
	readonly openedMultiDiff: boolean;
}

export interface IWorktreePollingStats {
	readonly activeRepoUri: string | undefined;
	readonly pollCount: number;
	readonly lastPolledRepoUri: string | undefined;
	readonly lastPollTimestamp: number | undefined;
	readonly isPollingActive: boolean;
}

/**
 * Optional feature-detected remote worktree methods on `IAdeCloudHostBackendService`.
 * Allows `AexusWorktreeService` to cooperate seamlessly with `adeCloudHostService`
 * without requiring tight coupling or modifications to `adeCloudHosts.ts`.
 */
interface IRemoteWorktreeBackendExtension {
	remoteWorktreeList?(authority: string, repoPath: string): Promise<string>;
	remoteWorktreeAdd?(authority: string, repoPath: string, options: {
		worktreePath: string;
		branch: string;
		commitish?: string;
		setupScript?: string;
	}): Promise<{ path: string; ok: boolean }>;
	remoteWorktreePrune?(authority: string, repoPath: string): Promise<string[]>;
	remoteWorktreeRemove?(authority: string, repoPath: string, worktreePath: string, force?: boolean): Promise<void>;
	remoteWorktreeDiskUsage?(authority: string, worktreePath: string): Promise<number>;
}

// ============================================================================
// Pure Helper Functions (Unit-Testable)
// ============================================================================

/**
 * Safely single-quotes a POSIX shell argument.
 */
export function shellQuotePosix(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Parses `git worktree list --porcelain -z` (NUL-separated) or
 * `git worktree list --porcelain` (newline-separated) into structured records.
 */
export function parseGitWorktreeListPorcelain(output: string): IParsedGitWorktree[] {
	if (!output || !output.trim()) {
		return [];
	}

	const isNulDelimited = output.includes('\0');
	const rawRecords = isNulDelimited
		? output.split('\0\0')
		: output.replace(/\r\n/g, '\n').split('\n\n');

	const results: IParsedGitWorktree[] = [];

	for (const rawRecord of rawRecords) {
		const lines = (isNulDelimited ? rawRecord.split('\0') : rawRecord.split('\n'))
			.map(l => l.trim())
			.filter(l => l.length > 0);
		if (lines.length === 0) {
			continue;
		}

		let wtPath: string | undefined;
		let head: string | undefined;
		let branch: string | undefined;
		let detached = false;
		let bare = false;
		let locked = false;
		let lockedReason: string | undefined;
		let prunable = false;
		let prunableReason: string | undefined;

		for (const line of lines) {
			if (line.startsWith('worktree ')) {
				wtPath = line.slice('worktree '.length);
			} else if (line.startsWith('HEAD ')) {
				head = line.slice('HEAD '.length);
			} else if (line.startsWith('branch ')) {
				const rawRef = line.slice('branch '.length);
				branch = rawRef.startsWith('refs/heads/') ? rawRef.slice('refs/heads/'.length) : rawRef;
			} else if (line === 'detached') {
				detached = true;
			} else if (line === 'bare') {
				bare = true;
			} else if (line === 'locked') {
				locked = true;
			} else if (line.startsWith('locked ')) {
				locked = true;
				lockedReason = line.slice('locked '.length);
			} else if (line === 'prunable') {
				prunable = true;
			} else if (line.startsWith('prunable ')) {
				prunable = true;
				prunableReason = line.slice('prunable '.length);
			}
		}

		if (!wtPath) {
			continue;
		}

		results.push({
			path: wtPath,
			head,
			branch,
			detached,
			bare,
			locked,
			lockedReason,
			prunable,
			prunableReason,
			isMain: results.length === 0,
		});
	}

	return results;
}

/**
 * Calculates the next non-colliding incrementing port offset and port map for a worktree.
 */
export function calculateWorktreePortAllocation(
	existingOffsets: Iterable<number>,
	options?: {
		readonly step?: number;
		readonly basePorts?: Readonly<Record<string, number>>;
		readonly preferredOffset?: number;
	}
): IWorktreePortAllocation {
	const step = Math.max(1, Math.floor(options?.step ?? DEFAULT_PORT_OFFSET_STEP));
	const basePorts = options?.basePorts ?? DEFAULT_WORKTREE_BASE_PORTS;
	const usedOffsets = new Set<number>();
	for (const offset of existingOffsets) {
		if (Number.isFinite(offset) && offset >= 0) {
			usedOffsets.add(Math.floor(offset));
		}
	}

	let offset: number;
	let slot: number;
	if (
		options?.preferredOffset !== undefined &&
		Number.isFinite(options.preferredOffset) &&
		options.preferredOffset > 0 &&
		!usedOffsets.has(Math.floor(options.preferredOffset))
	) {
		offset = Math.floor(options.preferredOffset);
		slot = Math.max(1, Math.round(offset / step));
	} else {
		slot = 1;
		while (usedOffsets.has(slot * step)) {
			slot++;
		}
		offset = slot * step;
	}

	const ports: Record<string, number> = {};
	for (const [key, base] of Object.entries(basePorts)) {
		ports[key] = base + offset;
	}

	return { slot, offset, ports };
}

/**
 * Idempotently merges worktree port offset variables into `.env.local` content.
 * Existing unrelated keys and comments are preserved; managed keys are updated in place.
 */
export function mergeEnvLocalWithPorts(
	existingEnvContent: string,
	allocation: IWorktreePortAllocation,
	meta: { readonly branch: string; readonly mainRepoUri: string }
): string {
	const managedEntries: Record<string, string> = {
		AEXUS_WORKTREE_SLOT: String(allocation.slot),
		AEXUS_WORKTREE_PORT_OFFSET: String(allocation.offset),
		AEXUS_WORKTREE_BRANCH: meta.branch,
	};
	for (const [key, port] of Object.entries(allocation.ports)) {
		managedEntries[key] = String(port);
	}

	const lines = existingEnvContent ? existingEnvContent.replace(/\r\n/g, '\n').split('\n') : [];
	const seenKeys = new Set<string>();
	const updatedLines: string[] = [];

	for (const line of lines) {
		const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
		if (match && Object.prototype.hasOwnProperty.call(managedEntries, match[1])) {
			const key = match[1];
			if (!seenKeys.has(key)) {
				updatedLines.push(`${key}=${managedEntries[key]}`);
				seenKeys.add(key);
			}
			continue;
		}
		updatedLines.push(line);
	}

	// Remove trailing empty lines before appending missing managed block
	while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
		updatedLines.pop();
	}

	const missingKeys = Object.keys(managedEntries).filter(k => !seenKeys.has(k));
	if (missingKeys.length > 0) {
		if (updatedLines.length > 0) {
			updatedLines.push('');
		}
		const hasHeader = updatedLines.some(l => l.includes('# Aexus Worktree Port Allocation'));
		if (!hasHeader) {
			updatedLines.push(`# Aexus Worktree Port Allocation (${meta.branch})`);
		}
		for (const key of missingKeys) {
			updatedLines.push(`${key}=${managedEntries[key]}`);
		}
	}

	return updatedLines.join('\n') + '\n';
}

/**
 * Resolves the fastest Copy-on-Write or symlink strategy for the target platform.
 */
export function resolveWorktreeDependencyStrategy(
	platform: WorktreePlatform,
	preferred?: WorktreeDependencyStrategy
): WorktreeDependencyStrategy {
	if (preferred) {
		return preferred;
	}
	switch (platform) {
		case 'darwin':
			return 'apfs-cow';
		case 'linux':
			return 'reflink-cow';
		case 'win32':
			return 'symlink';
	}
}

/**
 * Builds a fast POSIX shell snippet that clones dependency directories using
 * APFS CoW (`cp -cR` on macOS) or Linux `--reflink=auto`, automatically falling
 * back to `ln -sfn` symlinks when CoW is unavailable or cross-device.
 */
export function buildDependencySetupShellSnippet(options: {
	readonly platform: WorktreePlatform;
	readonly sourceRoot: string;
	readonly targetRoot: string;
	readonly dependencyDirs?: readonly string[];
	readonly strategy?: WorktreeDependencyStrategy;
}): string {
	const strategy = resolveWorktreeDependencyStrategy(options.platform, options.strategy);
	const dirs = options.dependencyDirs ?? DEFAULT_WORKTREE_DEPENDENCY_DIRS;
	const commands: string[] = [];

	for (const relDir of dirs) {
		const cleanRel = relDir.replace(/^\/+|\/+$/g, '');
		if (!cleanRel || cleanRel.includes('..')) {
			continue;
		}
		const src = shellQuotePosix(`${options.sourceRoot.replace(/\/+$/, '')}/${cleanRel}`);
		const dst = shellQuotePosix(`${options.targetRoot.replace(/\/+$/, '')}/${cleanRel}`);

		if (strategy === 'apfs-cow') {
			commands.push(`if [ -e ${src} ] && [ ! -e ${dst} ]; then cp -cR ${src} ${dst} 2>/dev/null || ln -sfn ${src} ${dst}; fi`);
		} else if (strategy === 'reflink-cow') {
			commands.push(`if [ -e ${src} ] && [ ! -e ${dst} ]; then cp --reflink=auto -a ${src} ${dst} 2>/dev/null || ln -sfn ${src} ${dst}; fi`);
		} else if (strategy === 'copy') {
			commands.push(`if [ -e ${src} ] && [ ! -e ${dst} ]; then cp -a ${src} ${dst}; fi`);
		} else {
			commands.push(`if [ -e ${src} ] && [ ! -e ${dst} ]; then ln -sfn ${src} ${dst}; fi`);
		}
	}

	return commands.join(' && ');
}

/**
 * Builds a single-roundtrip remote POSIX shell command for creating a worktree
 * on an `aexus-ssh://` host with fast reflink/symlink dependency sharing.
 */
export function buildRemoteWorktreeCreateScript(options: {
	readonly repoPath: string;
	readonly worktreePath: string;
	readonly branch: string;
	readonly commitish?: string;
	readonly dependencyDirs?: readonly string[];
	readonly platform?: WorktreePlatform;
	readonly strategy?: WorktreeDependencyStrategy;
}): string {
	const branch = options.branch.trim();
	const commitish = (options.commitish || 'HEAD').trim();
	const wtPath = options.worktreePath.trim();
	if (!branch || branch.startsWith('-')) {
		throw new Error(`Invalid worktree branch name: ${options.branch}`);
	}
	if (commitish.startsWith('-')) {
		throw new Error(`Invalid worktree commitish: ${commitish}`);
	}
	if (!wtPath || wtPath.startsWith('-')) {
		throw new Error(`Invalid worktree path: ${options.worktreePath}`);
	}
	const repoQ = shellQuotePosix(options.repoPath);
	const wtQ = shellQuotePosix(wtPath);
	const branchQ = shellQuotePosix(branch);
	const commitishQ = shellQuotePosix(commitish);
	const depSnippet = buildDependencySetupShellSnippet({
		platform: options.platform ?? 'linux',
		sourceRoot: options.repoPath,
		targetRoot: wtPath,
		dependencyDirs: options.dependencyDirs,
		strategy: options.strategy,
	});
	const addCmd = `git -C ${repoQ} worktree add -b ${branchQ} -- ${wtQ} ${commitishQ} 2>/dev/null || git -C ${repoQ} worktree add -- ${wtQ} ${branchQ}`;
	return depSnippet ? `${addCmd} && (${depSnippet})` : addCmd;
}

/**
 * Sanitizes a branch name into a filesystem-safe worktree directory name.
 */
export function sanitizeWorktreeDirName(branch: string): string {
	const cleaned = branch.trim().replace(/^refs\/heads\//, '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '');
	return cleaned || 'worktree';
}

/**
 * Formats a worktree's display label, ensuring detached-HEAD worktrees NEVER
 * render a raw 40-char commit SHA (`branch || <folderBasename> @<7-char-head>`).
 */
export function formatWorktreeDisplayLabel(wt: {
	readonly branch?: string;
	readonly head?: string;
	readonly detached?: boolean;
	readonly name?: string;
	readonly uri?: URI;
}): string {
	const isRawSha = (v: string | undefined): boolean => Boolean(v && /^[0-9a-f]{40}$/i.test(v.trim()));
	const rawBranch = wt.branch?.trim();
	if (rawBranch && !wt.detached && rawBranch !== 'detached' && rawBranch !== 'HEAD' && !isRawSha(rawBranch)) {
		return rawBranch;
	}
	const folderName = (wt.name?.trim() || (wt.uri ? basename(wt.uri) : '') || 'worktree');
	const shaSource = wt.head?.trim() || (isRawSha(rawBranch) ? rawBranch : undefined);
	const shortHead = shaSource ? shaSource.slice(0, 7) : '';
	return shortHead ? `${folderName} @${shortHead}` : folderName;
}

/**
 * Formats byte count into a compact human-readable disk usage string.
 */
export function formatWorktreeDiskUsage(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
		return '';
	}
	if (bytes < 1024) {
		return '<1 KB';
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getCurrentPlatform(): WorktreePlatform {
	if (isMacintosh) {
		return 'darwin';
	}
	if (isWindows) {
		return 'win32';
	}
	return isLinux ? 'linux' : 'darwin';
}

function normalizeRepoUri(uri: URI): URI {
	const stripped = removeTrailingPathSeparator(uri);
	if (stripped.scheme === AEXUS_SSH_SCHEME && stripped.authority) {
		return stripped.with({ authority: stripped.authority.toLowerCase() });
	}
	return stripped;
}

// ============================================================================
// Service Interface & Implementation
// ============================================================================

export const IAexusWorktreeService = createDecorator<IAexusWorktreeService>('aexusWorktreeService');

export interface IAexusWorktreeService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeWorktrees: Event<URI | undefined>;

	getWorktrees(mainRepoUri: URI): readonly IAexusWorktreeEntry[];
	getAllWorktrees(): readonly IAexusWorktreeEntry[];
	discoverWorktrees(mainRepoUri: URI): Promise<readonly IAexusWorktreeEntry[]>;

	createWorktree(mainRepoUri: URI, options: ICreateWorktreeOptions): Promise<IAexusWorktreeEntry>;
	createMultiRepoWorktrees(repoUris: readonly URI[], options: IMultiRepoWorktreeOptions): Promise<IMultiRepoWorktreeResult>;
	removeWorktree(mainRepoUri: URI, worktreeUri: URI, force?: boolean): Promise<void>;
	pruneWorktrees(mainRepoUri: URI): Promise<IWorktreePruneResult>;

	refreshDiskUsage(worktreeUri: URI): Promise<number | undefined>;
	setActiveRepository(mainRepoUri: URI | undefined): void;
	getPollingStats(): IWorktreePollingStats;

	openArenaCompare(leftUri: URI, rightUri: URI, options?: IArenaCompareOptions): Promise<IArenaCompareResult>;
}

interface IGitApiWorktreeState {
	readonly name: string;
	readonly path: string;
	readonly ref: string;
	readonly detached: boolean;
	readonly main: boolean;
}

interface IGitApiRepositoryState {
	readonly worktrees?: readonly IGitApiWorktreeState[];
}

interface IDiskUsageCacheEntry {
	readonly bytes: number;
	readonly expiresAt: number;
}

export class AexusWorktreeService extends Disposable implements IAexusWorktreeService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeWorktrees = this._register(new Emitter<URI | undefined>());
	readonly onDidChangeWorktrees: Event<URI | undefined> = this._onDidChangeWorktrees.event;

	private readonly _worktreesByMainRepo = new Map<string, IAexusWorktreeEntry[]>();
	private readonly _diskUsageCache = new Map<string, IDiskUsageCacheEntry>();
	private readonly _diskUsageLimiter = new Limiter<number | undefined>(2);
	private readonly _pollTimer = this._register(new MutableDisposable());

	private _activeRepoUri: URI | undefined;
	private _pollCount = 0;
	private _lastPolledRepoUri: string | undefined;
	private _lastPollTimestamp: number | undefined;
	private _pollIntervalMs: number = ACTIVE_POLL_INTERVAL_MS;
	private readonly cloudHostService: IAdeCloudHostBackendService | undefined;

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IFileService private readonly fileService: IFileService,
		@IOpenerService private readonly openerService: IOpenerService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@ILogService private readonly logService: ILogService,
		@INotificationService private readonly notificationService: INotificationService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		this.cloudHostService = instantiationService.invokeFunction(accessor => {
			try {
				return accessor.get(IAdeCloudHostBackendService);
			} catch {
				return undefined;
			}
		});
	}

	setPollIntervalMs(intervalMs: number): void {
		this._pollIntervalMs = intervalMs;
		this._restartActiveOnlyPolling();
	}

	private get remoteBackend(): IRemoteWorktreeBackendExtension | undefined {
		return this.cloudHostService as unknown as IRemoteWorktreeBackendExtension | undefined;
	}

	getWorktrees(mainRepoUri: URI): readonly IAexusWorktreeEntry[] {
		const key = normalizeRepoUri(mainRepoUri).toString();
		return this._worktreesByMainRepo.get(key) ?? [];
	}

	getAllWorktrees(): readonly IAexusWorktreeEntry[] {
		const all: IAexusWorktreeEntry[] = [];
		for (const list of this._worktreesByMainRepo.values()) {
			all.push(...list);
		}
		return all;
	}

	setActiveRepository(mainRepoUri: URI | undefined): void {
		const normalized = mainRepoUri ? normalizeRepoUri(mainRepoUri) : undefined;
		const nextKey = normalized?.toString();
		const prevKey = this._activeRepoUri?.toString();
		if (nextKey === prevKey) {
			return;
		}
		this._activeRepoUri = normalized;
		this._restartActiveOnlyPolling();
	}

	getPollingStats(): IWorktreePollingStats {
		return {
			activeRepoUri: this._activeRepoUri?.toString(),
			pollCount: this._pollCount,
			lastPolledRepoUri: this._lastPolledRepoUri,
			lastPollTimestamp: this._lastPollTimestamp,
			isPollingActive: Boolean(this._activeRepoUri && this._pollTimer.value),
		};
	}

	private _restartActiveOnlyPolling(): void {
		this._pollTimer.clear();
		if (!this._activeRepoUri || this._pollIntervalMs <= 0 || this._store.isDisposed) {
			return;
		}
		const target = this._activeRepoUri;
		const targetKey = target.toString();
		let cancelled = false;
		let handle: ReturnType<typeof setTimeout> | undefined;
		const scheduleNext = () => {
			if (cancelled || this._store.isDisposed) {
				return;
			}
			handle = setTimeout(async () => {
				handle = undefined;
				if (cancelled || this._store.isDisposed || !this._activeRepoUri || this._activeRepoUri.toString() !== targetKey) {
					return;
				}
				this._pollCount++;
				this._lastPolledRepoUri = targetKey;
				this._lastPollTimestamp = Date.now();
				try {
					await this.discoverWorktrees(target);
				} catch {
					// Ignore transient git poll errors
				} finally {
					scheduleNext();
				}
			}, this._pollIntervalMs);
		};
		scheduleNext();
		this._pollTimer.value = toDisposable(() => {
			cancelled = true;
			if (handle !== undefined) {
				clearTimeout(handle);
				handle = undefined;
			}
		});
	}

	async discoverWorktrees(mainRepoUri: URI): Promise<readonly IAexusWorktreeEntry[]> {
		const normMain = normalizeRepoUri(mainRepoUri);
		const key = normMain.toString();
		const isRemote = isCloudProjectUri(normMain);

		let parsed: IParsedGitWorktree[] = [];
		let remoteOs: 'linux' | 'macos' | 'windows' | undefined;
		if (isRemote) {
			const host = await this.cloudHostService?.getHost(normMain.authority).catch(() => undefined);
			remoteOs = host?.os;
			parsed = await this._discoverRemoteWorktrees(normMain);
		} else {
			parsed = await this._discoverLocalWorktrees(normMain);
		}

		const entries: IAexusWorktreeEntry[] = [];
		for (const raw of parsed) {
			const wtUri = isRemote
				? buildCloudProjectUri(normMain.authority, raw.path, remoteOs)
				: normalizeRepoUri(URI.file(raw.path));
			const meta = await this._readWorktreeMetadata(wtUri);
			const exists = await this.fileService.exists(wtUri).catch(() => !raw.prunable);
			const cachedDisk = this._diskUsageCache.get(wtUri.toString());
			const diskUsageBytes = cachedDisk && cachedDisk.expiresAt > Date.now() ? cachedDisk.bytes : undefined;

			const rawBranchIsSha = Boolean(raw.branch && /^[0-9a-f]{40}$/i.test(raw.branch.trim()));
			const cleanBranch = rawBranchIsSha ? undefined : raw.branch;
			const resolvedHead = raw.head || (rawBranchIsSha ? raw.branch?.trim() : undefined);
			const isDetached = raw.detached || rawBranchIsSha;
			const folderName = basename(wtUri) || cleanBranch || 'worktree';

			entries.push({
				uri: wtUri,
				mainRepoUri: normMain,
				name: folderName,
				branch: cleanBranch || meta?.branch || formatWorktreeDisplayLabel({
					branch: cleanBranch,
					head: resolvedHead,
					detached: isDetached,
					name: folderName,
					uri: wtUri,
				}),
				head: resolvedHead,
				detached: isDetached,
				isMain: raw.isMain,
				isRemote,
				isExternal: !raw.isMain && !meta,
				locked: raw.locked,
				prunable: raw.prunable || !exists,
				missing: !exists,
				portOffset: meta?.portOffset,
				ports: meta?.ports,
				dependencyStrategy: meta?.dependencyStrategy,
				diskUsageBytes,
			});
		}

		this._worktreesByMainRepo.set(key, entries);
		this._onDidChangeWorktrees.fire(normMain);

		// Kick off async incremental disk usage stats for non-main existing worktrees
		for (const entry of entries) {
			if (!entry.isMain && !entry.missing && entry.diskUsageBytes === undefined) {
				void this.refreshDiskUsage(entry.uri).catch(() => undefined);
			}
		}

		return entries;
	}

	private async _discoverLocalWorktrees(mainRepoUri: URI): Promise<IParsedGitWorktree[]> {
		try {
			const state = await this.commandService.executeCommand<IGitApiRepositoryState | null>(
				'git.api.getRepositoryState',
				mainRepoUri.toString(),
			);
			if (state?.worktrees && state.worktrees.length > 0) {
				return state.worktrees.map((wt, idx) => {
					const rawRef = wt.ref?.trim();
					const refIsSha = Boolean(rawRef && /^[0-9a-f]{40}$/i.test(rawRef));
					const detached = Boolean(wt.detached) || refIsSha;
					return {
						path: wt.path,
						head: refIsSha ? rawRef : undefined,
						branch: detached ? undefined : (rawRef?.startsWith('refs/heads/') ? rawRef.slice('refs/heads/'.length) : rawRef),
						detached,
						bare: false,
						locked: false,
						prunable: false,
						isMain: Boolean(wt.main) || idx === 0,
					};
				});
			}
		} catch (err) {
			this.logService.trace(`[AexusWorktreeService] git.api.getRepositoryState failed for ${mainRepoUri.toString()}: ${err}`);
		}

		// VFS fallback: inspect .git/worktrees/* for external worktrees even before git extension activates
		return this._discoverWorktreesViaGitDirVfs(mainRepoUri);
	}

	private async _discoverRemoteWorktrees(mainRepoUri: URI): Promise<IParsedGitWorktree[]> {
		if (this.cloudHostService?.remoteGitWorktreeList) {
			try {
				const remoteList = await this.cloudHostService.remoteGitWorktreeList(mainRepoUri.authority, mainRepoUri.path);
				if (remoteList.length > 0) {
					return remoteList.map((wt, idx) => ({
						path: wt.path,
						head: wt.head,
						branch: wt.branch,
						detached: Boolean(wt.detached),
						bare: Boolean(wt.bare),
						locked: Boolean(wt.locked),
						prunable: Boolean(wt.prunable),
						isMain: idx === 0,
					}));
				}
			} catch (err) {
				this.logService.warn(`[AexusWorktreeService] remoteGitWorktreeList failed: ${err}`);
			}
		}
		const backend = this.remoteBackend;
		if (backend?.remoteWorktreeList) {
			try {
				const porcelain = await backend.remoteWorktreeList(mainRepoUri.authority, mainRepoUri.path);
				const parsed = parseGitWorktreeListPorcelain(porcelain);
				if (parsed.length > 0) {
					return parsed;
				}
			} catch (err) {
				this.logService.warn(`[AexusWorktreeService] remoteWorktreeList failed: ${err}`);
			}
		}
		return this._discoverWorktreesViaGitDirVfs(mainRepoUri);
	}

	/**
	 * Pure IFileService fallback that reads `.git/worktrees/<name>/gitdir` & `HEAD`,
	 * working identically on local `file://` and remote `aexus-ssh://` workspaces.
	 */
	private async _discoverWorktreesViaGitDirVfs(mainRepoUri: URI): Promise<IParsedGitWorktree[]> {
		const gitWorktreesDir = joinPath(mainRepoUri, '.git', 'worktrees');
		let resolved;
		try {
			resolved = await this.fileService.resolve(gitWorktreesDir);
		} catch {
			return [];
		}

		const results: IParsedGitWorktree[] = [{
			path: mainRepoUri.scheme === AEXUS_SSH_SCHEME ? mainRepoUri.path : mainRepoUri.fsPath,
			branch: await this._readBranchFromHeadFile(joinPath(mainRepoUri, '.git', 'HEAD')),
			detached: false,
			bare: false,
			locked: false,
			prunable: false,
			isMain: true,
		}];

		for (const child of resolved.children ?? []) {
			if (!child.isDirectory) {
				continue;
			}
			try {
				const gitdirContent = (await this.fileService.readFile(joinPath(child.resource, 'gitdir'))).value.toString().trim();
				if (!gitdirContent) {
					continue;
				}
				const wtPath = gitdirContent.endsWith('/.git')
					? gitdirContent.slice(0, -'/.git'.length)
					: gitdirContent.replace(/[\\/]\.git$/, '');
				const headInfo = await this._readHeadDetails(joinPath(child.resource, 'HEAD'));
				const locked = await this.fileService.exists(joinPath(child.resource, 'locked')).catch(() => false);
				results.push({
					path: wtPath,
					branch: headInfo.branch,
					head: headInfo.head,
					detached: headInfo.detached,
					bare: false,
					locked,
					prunable: false,
					isMain: false,
				});
			} catch {
				// Ignore unreadable worktree metadata dir
			}
		}

		return results;
	}

	private async _readBranchFromHeadFile(headUri: URI): Promise<string | undefined> {
		const details = await this._readHeadDetails(headUri);
		return details.branch;
	}

	private async _readHeadDetails(headUri: URI): Promise<{ branch?: string; head?: string; detached: boolean }> {
		try {
			const raw = (await this.fileService.readFile(headUri)).value.toString().trim();
			if (raw.startsWith('ref: ')) {
				const ref = raw.slice('ref: '.length).trim();
				return {
					branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref,
					detached: false,
				};
			}
			return { head: raw, detached: true };
		} catch {
			return { detached: false };
		}
	}

	async createWorktree(mainRepoUri: URI, options: ICreateWorktreeOptions): Promise<IAexusWorktreeEntry> {
		const normMain = normalizeRepoUri(mainRepoUri);
		const isRemote = isCloudProjectUri(normMain);
		const branch = options.branch.trim();
		if (!branch) {
			throw new Error('Branch name is required to create a worktree.');
		}

		const existing = this.getWorktrees(normMain);
		const usedOffsets = existing
			.map(w => w.portOffset)
			.filter((v): v is number => typeof v === 'number');
		const allocation = calculateWorktreePortAllocation(usedOffsets, {
			step: options.portStep,
			basePorts: options.basePorts,
		});
		const remoteHost = isRemote
			? await this.cloudHostService?.getHost(normMain.authority).catch(() => undefined)
			: undefined;
		const remoteHostOs = remoteHost?.os;
		const platform: WorktreePlatform = isRemote
			? (remoteHostOs === 'windows' ? 'win32' : remoteHostOs === 'macos' ? 'darwin' : 'linux')
			: getCurrentPlatform();
		const strategy = resolveWorktreeDependencyStrategy(platform, options.dependencyStrategy);
		const dirName = sanitizeWorktreeDirName(branch);

		let worktreeUri: URI;
		if (isRemote) {
			const defaultRemoteWtPath = options.path
				?? `${dirname(normMain).path.replace(/\/+$/, '')}/${basename(normMain)}.worktrees/${dirName}`;
			const backend = this.remoteBackend;
			if (this.cloudHostService?.remoteGitWorktreeAdd) {
				const res = await this.cloudHostService.remoteGitWorktreeAdd(normMain.authority, normMain.path, {
					worktreePath: defaultRemoteWtPath,
					branch,
					baseRef: options.commitish,
					createBranch: true,
					linkDependencies: strategy !== 'copy',
					copyEnvFiles: options.copyEnvFiles !== false,
				});
				worktreeUri = buildCloudProjectUri(normMain.authority, res.path || defaultRemoteWtPath, remoteHostOs);
			} else if (backend?.remoteWorktreeAdd) {
				const setupScript = buildRemoteWorktreeCreateScript({
					repoPath: normMain.path,
					worktreePath: defaultRemoteWtPath,
					branch,
					commitish: options.commitish,
					dependencyDirs: options.dependencyDirs,
					platform,
					strategy,
				});
				const res = await backend.remoteWorktreeAdd(normMain.authority, normMain.path, {
					worktreePath: defaultRemoteWtPath,
					branch,
					commitish: options.commitish,
					setupScript,
				});
				worktreeUri = buildCloudProjectUri(normMain.authority, res.path || defaultRemoteWtPath, remoteHostOs);
			} else {
				throw new Error('Remote worktree creation requires remoteGitWorktreeAdd on the SSH cloud host backend.');
			}
		} else {
			const createdPath = await this.commandService.executeCommand<string | null>(
				'git.api.createWorktree',
				normMain.toString(),
				{
					branch,
					path: options.path,
					commitish: options.commitish,
					noTrack: options.noTrack,
					waitForSetup: options.waitForSetup ?? true,
				},
			);
			if (!createdPath) {
				throw new Error(`Failed to create Git worktree for ${normMain.fsPath}`);
			}
			worktreeUri = normalizeRepoUri(URI.file(createdPath));
		}

		// Copy .env* files if requested (default: true)
		if (options.copyEnvFiles !== false) {
			await this._copyEnvFilesToWorktree(normMain, worktreeUri);
		}

		// Inject port offsets into .env.local and persist .aexus/worktree.json
		await this._writePortOffsetsAndMetadata(normMain, worktreeUri, branch, allocation, strategy);

		const entry: IAexusWorktreeEntry = {
			uri: worktreeUri,
			mainRepoUri: normMain,
			name: basename(worktreeUri) || dirName,
			branch,
			detached: false,
			isMain: false,
			isRemote,
			isExternal: false,
			locked: false,
			prunable: false,
			missing: false,
			portOffset: allocation.offset,
			ports: allocation.ports,
			dependencyStrategy: strategy,
		};

		const list = [...this.getWorktrees(normMain).filter(w => w.uri.toString() !== worktreeUri.toString()), entry];
		this._worktreesByMainRepo.set(normMain.toString(), list);
		this._onDidChangeWorktrees.fire(normMain);

		// Async incremental disk usage scan
		void this.refreshDiskUsage(worktreeUri).catch(() => undefined);

		return entry;
	}

	async createMultiRepoWorktrees(
		repoUris: readonly URI[],
		options: IMultiRepoWorktreeOptions,
	): Promise<IMultiRepoWorktreeResult> {
		const targetRepos = repoUris.length > 0
			? repoUris
			: this.workspaceContextService.getWorkspace().folders.map(f => f.uri);

		const created: IAexusWorktreeEntry[] = [];
		const failed: { readonly repoUri: URI; readonly error: string }[] = [];

		await Promise.all(targetRepos.map(async repoUri => {
			try {
				const entry = await this.createWorktree(repoUri, {
					branch: options.branch,
					commitish: options.commitish,
					waitForSetup: options.waitForSetup ?? true,
					dependencyStrategy: options.dependencyStrategy,
					copyEnvFiles: options.copyEnvFiles,
				});
				created.push(entry);
			} catch (err) {
				failed.push({
					repoUri,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}));

		return {
			branch: options.branch,
			created,
			failed,
		};
	}

	async removeWorktree(mainRepoUri: URI, worktreeUri: URI, force = false): Promise<void> {
		const normMain = normalizeRepoUri(mainRepoUri);
		const normWt = normalizeRepoUri(worktreeUri);
		if (normWt.toString() === normMain.toString()) {
			throw new Error('Refusing to remove the main repository as a worktree.');
		}
		const isRemote = isCloudProjectUri(normMain);

		if (isRemote) {
			const backend = this.remoteBackend;
			if (this.cloudHostService?.remoteGitWorktreeRemove) {
				await this.cloudHostService.remoteGitWorktreeRemove(normMain.authority, normMain.path, normWt.path, force);
			} else if (backend?.remoteWorktreeRemove) {
				await backend.remoteWorktreeRemove(normMain.authority, normMain.path, normWt.path, force);
			} else {
				throw new Error('Remote worktree removal requires remoteGitWorktreeRemove on the SSH cloud host backend.');
			}
		} else {
			await this.commandService.executeCommand('git.api.deleteWorktree', normMain.toString(), normWt.fsPath, { force });
			const stillExists = await this.fileService.exists(normWt).catch(() => false);
			if (stillExists) {
				return;
			}
		}

		const prev = this.getWorktrees(normMain);
		this._worktreesByMainRepo.set(
			normMain.toString(),
			prev.filter(w => w.uri.toString() !== normWt.toString()),
		);
		this._diskUsageCache.delete(normWt.toString());
		this._onDidChangeWorktrees.fire(normMain);
	}

	async pruneWorktrees(mainRepoUri: URI): Promise<IWorktreePruneResult> {
		const normMain = normalizeRepoUri(mainRepoUri);
		const isRemote = isCloudProjectUri(normMain);
		const current = this.getWorktrees(normMain).length > 0
			? this.getWorktrees(normMain)
			: await this.discoverWorktrees(normMain);

		const prunedUris: URI[] = [];
		const errors: string[] = [];

		if (isRemote) {
			if (this.cloudHostService?.remoteGitWorktreePrune) {
				try {
					await this.cloudHostService.remoteGitWorktreePrune(normMain.authority, normMain.path);
				} catch (err) {
					errors.push(err instanceof Error ? err.message : String(err));
				}
			} else if (this.remoteBackend?.remoteWorktreePrune) {
				try {
					const remotePruned = await this.remoteBackend.remoteWorktreePrune(normMain.authority, normMain.path);
					for (const p of remotePruned) {
						prunedUris.push(buildCloudProjectUri(normMain.authority, p));
					}
				} catch (err) {
					errors.push(err instanceof Error ? err.message : String(err));
				}
			}
		}

		const remaining: IAexusWorktreeEntry[] = [];
		for (const wt of current) {
			if (wt.isMain) {
				remaining.push(wt);
				continue;
			}
			const exists = await this.fileService.exists(wt.uri).catch(() => false);
			if (!exists || wt.prunable || wt.missing) {
				let removed = !exists;
				// Programmatic non-interactive git cleanup for local prunable worktrees
				if (!isRemote && exists) {
					await this.commandService.executeCommand('git.api.deleteWorktree', normMain.toString(), wt.uri.fsPath, { force: true }).catch(() => undefined);
					removed = !(await this.fileService.exists(wt.uri).catch(() => false));
				}
				if (removed) {
					if (!prunedUris.some(u => u.toString() === wt.uri.toString())) {
						prunedUris.push(wt.uri);
					}
					this._diskUsageCache.delete(wt.uri.toString());
				} else {
					remaining.push(wt);
				}
			} else {
				remaining.push(wt);
			}
		}

		this._worktreesByMainRepo.set(normMain.toString(), remaining);
		this._onDidChangeWorktrees.fire(normMain);

		return {
			mainRepoUri: normMain,
			prunedUris,
			errors,
		};
	}

	async refreshDiskUsage(worktreeUri: URI): Promise<number | undefined> {
		const normWt = normalizeRepoUri(worktreeUri);
		const cacheKey = normWt.toString();
		const cached = this._diskUsageCache.get(cacheKey);
		if (cached && cached.expiresAt > Date.now()) {
			return cached.bytes;
		}

		return this._diskUsageLimiter.queue(async () => {
			let bytes: number | undefined;
			if (isCloudProjectUri(normWt)) {
				if (this.cloudHostService?.remoteGitWorktreeDiskUsage) {
					bytes = await this.cloudHostService.remoteGitWorktreeDiskUsage(normWt.authority, normWt.path).catch(() => undefined);
				} else if (this.remoteBackend?.remoteWorktreeDiskUsage) {
					bytes = await this.remoteBackend.remoteWorktreeDiskUsage(normWt.authority, normWt.path).catch(() => undefined);
				}
			} else {
				const usage = await this.commandService.executeCommand<{ bytes: number } | null>(
					'git.api.getWorktreeDiskUsage',
					normWt.toString(),
				).catch(() => null);
				if (usage && typeof usage.bytes === 'number') {
					bytes = usage.bytes;
				}
			}

			if (bytes !== undefined) {
				this._diskUsageCache.set(cacheKey, {
					bytes,
					expiresAt: Date.now() + DISK_USAGE_CACHE_TTL_MS,
				});
				this._patchWorktreeDiskUsage(normWt, bytes);
			}
			return bytes;
		});
	}

	private _patchWorktreeDiskUsage(worktreeUri: URI, bytes: number): void {
		const wtKey = worktreeUri.toString();
		for (const [repoKey, list] of this._worktreesByMainRepo.entries()) {
			const idx = list.findIndex(w => w.uri.toString() === wtKey);
			if (idx !== -1) {
				const updated = [...list];
				updated[idx] = { ...updated[idx], diskUsageBytes: bytes, diskUsageLoading: false };
				this._worktreesByMainRepo.set(repoKey, updated);
				this._onDidChangeWorktrees.fire(URI.parse(repoKey));
				break;
			}
		}
	}

	async openArenaCompare(
		leftUri: URI,
		rightUri: URI,
		options?: IArenaCompareOptions,
	): Promise<IArenaCompareResult> {
		const normLeft = normalizeRepoUri(leftUri);
		const normRight = normalizeRepoUri(rightUri);

		const leftMeta = await this._readWorktreeMetadata(normLeft);
		const rightMeta = await this._readWorktreeMetadata(normRight);

		const leftPort = leftMeta?.ports?.PORT ?? leftMeta?.ports?.VITE_PORT ?? DEFAULT_WORKTREE_BASE_PORTS.PORT;
		const rightPort = rightMeta?.ports?.PORT ?? rightMeta?.ports?.VITE_PORT ?? (DEFAULT_WORKTREE_BASE_PORTS.PORT + DEFAULT_PORT_OFFSET_STEP);

		const leftPreviewUrl = options?.leftPreviewUrl ?? `http://127.0.0.1:${leftPort}`;
		const rightPreviewUrl = options?.rightPreviewUrl ?? `http://127.0.0.1:${rightPort}`;

		let openedPreviews = false;
		let openedMultiDiff = false;

		if (options?.openPreview !== false) {
			try {
				await this.commandService.executeCommand('workbench.action.browser.open', leftPreviewUrl);
				await this.commandService.executeCommand('workbench.action.browser.open', rightPreviewUrl, { sideBySide: true });
				openedPreviews = true;
			} catch {
				// Fallback to opener service if integrated browser command is unavailable
				try {
					await this.openerService.open(URI.parse(leftPreviewUrl));
					openedPreviews = true;
				} catch {
					openedPreviews = false;
				}
			}
		}

		if (options?.openMultiDiff !== false) {
			try {
				await this.commandService.executeCommand('aexus.ade.openProjectMultiDiff', normRight);
				openedMultiDiff = true;
			} catch {
				// Fallback to built-in git view changes command
				try {
					await this.commandService.executeCommand('git.viewChanges');
					openedMultiDiff = true;
				} catch {
					openedMultiDiff = false;
				}
			}
		}

		if (!openedPreviews && !openedMultiDiff) {
			this.notificationService?.info(`Worktree Arena Compare ready: ${basename(normLeft)} ↔ ${basename(normRight)}`);
		}

		return {
			leftUri: normLeft,
			rightUri: normRight,
			leftPreviewUrl,
			rightPreviewUrl,
			openedPreviews,
			openedMultiDiff,
		};
	}

	private async _copyEnvFilesToWorktree(mainRepoUri: URI, worktreeUri: URI): Promise<void> {
		for (const envName of DEFAULT_WORKTREE_ENV_FILES) {
			const src = joinPath(mainRepoUri, envName);
			const dst = joinPath(worktreeUri, envName);
			try {
				const srcExists = await this.fileService.exists(src);
				if (!srcExists) {
					continue;
				}
				const dstExists = await this.fileService.exists(dst);
				if (dstExists) {
					continue;
				}
				const content = await this.fileService.readFile(src);
				await this.fileService.writeFile(dst, content.value);
			} catch {
				// Best-effort env copy
			}
		}
	}

	private async _writePortOffsetsAndMetadata(
		mainRepoUri: URI,
		worktreeUri: URI,
		branch: string,
		allocation: IWorktreePortAllocation,
		strategy: WorktreeDependencyStrategy,
	): Promise<void> {
		// 1. Update .env.local with port offsets
		const envLocalUri = joinPath(worktreeUri, '.env.local');
		try {
			let existingContent = '';
			if (await this.fileService.exists(envLocalUri)) {
				existingContent = (await this.fileService.readFile(envLocalUri)).value.toString();
			}
			const nextEnv = mergeEnvLocalWithPorts(existingContent, allocation, {
				branch,
				mainRepoUri: mainRepoUri.toString(),
			});
			await this.fileService.writeFile(envLocalUri, VSBuffer.fromString(nextEnv));
		} catch (err) {
			this.logService.warn(`[AexusWorktreeService] Failed to write .env.local: ${err}`);
		}

		// 2. Write .aexus/worktree.json
		const metaUri = joinPath(worktreeUri, WORKTREE_METADATA_REL_PATH);
		const metadata: IAexusWorktreeMetadata = {
			version: 1,
			branch,
			mainRepoUri: mainRepoUri.toString(),
			worktreeUri: worktreeUri.toString(),
			slot: allocation.slot,
			portOffset: allocation.offset,
			ports: allocation.ports,
			dependencyStrategy: strategy,
			createdAt: Date.now(),
		};
		try {
			await this.fileService.writeFile(metaUri, VSBuffer.fromString(JSON.stringify(metadata, null, 2) + '\n'));
		} catch (err) {
			this.logService.warn(`[AexusWorktreeService] Failed to write ${WORKTREE_METADATA_REL_PATH}: ${err}`);
		}
	}

	private async _readWorktreeMetadata(worktreeUri: URI): Promise<IAexusWorktreeMetadata | undefined> {
		const metaUri = joinPath(worktreeUri, WORKTREE_METADATA_REL_PATH);
		try {
			const content = await this.fileService.readFile(metaUri);
			const parsed = JSON.parse(content.value.toString()) as Partial<IAexusWorktreeMetadata>;
			if (parsed && parsed.version === 1 && typeof parsed.portOffset === 'number') {
				return parsed as IAexusWorktreeMetadata;
			}
		} catch {
			// External worktree or no metadata file
		}
		return undefined;
	}
}

registerSingleton(IAexusWorktreeService, AexusWorktreeService, InstantiationType.Delayed);
