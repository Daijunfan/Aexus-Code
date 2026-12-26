/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { matchesFuzzy } from '../../../../base/common/filters.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { posix } from '../../../../base/common/path.js';
import { basename, joinPath } from '../../../../base/common/resources.js';
import { newWriteableStream, ReadableStreamEvents } from '../../../../base/common/stream.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelContentProvider, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import {
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
} from '../common/ade.js';
import {
	AdeCloudHostOs,
	AEXUS_SSH_GIT_HEAD_SCHEME,
	AEXUS_SSH_SCHEME,
	buildCloudProjectUri,
	formatCloudHostTargetLabel,
	formatLiveRemoteDirInput,
	guessRemoteUserHomeDirectory,
	IAdeCloudHost,
	IAdeCloudHostBackendService,
	IAdeRemoteDirEntry,
	isShallowRemoteRootPath,
	normalizeRemoteProjectPath,
	parseLiveRemotePathInput,
	resolveInitialCloudHostDirectory,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import {
	createFileSystemProviderError,
	FileChangeType,
	FilePermission,
	FileSystemProviderCapabilities,
	FileSystemProviderErrorCode,
	FileType,
	IFileChange,
	IFileDeleteOptions,
	IFileOverwriteOptions,
	IFileReadStreamOptions,
	IFileService,
	IFileSystemProviderWithFileFolderCopyCapability,
	IFileSystemProviderWithFileReadStreamCapability,
	IFileSystemProviderWithFileReadWriteCapability,
	IFileWriteOptions,
	IStat,
	IWatchOptions,
} from '../../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputButton, IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';

function toUint8Array(value: unknown): Uint8Array {
	if (value instanceof VSBuffer) {
		return value.buffer instanceof Uint8Array ? value.buffer : new Uint8Array(0);
	}
	if (value instanceof Uint8Array) {
		return value;
	}
	return new Uint8Array(0);
}

function toVsFileType(kind: 'file' | 'directory' | 'symlink' | 'unknown'): FileType {
	switch (kind) {
		case 'directory':
			return FileType.Directory;
		case 'file':
			return FileType.File;
		case 'symlink':
			return FileType.SymbolicLink;
		default:
			return FileType.Unknown;
	}
}

function mapRemoteFsError(err: unknown): Error {
	const msg = err instanceof Error ? err.message : String(err);
	if (msg.includes('[ENOENT]')) {
		return createFileSystemProviderError(msg, FileSystemProviderErrorCode.FileNotFound);
	}
	if (msg.includes('[EEXIST]')) {
		return createFileSystemProviderError(msg, FileSystemProviderErrorCode.FileExists);
	}
	if (msg.includes('[EISDIR]')) {
		return createFileSystemProviderError(msg, FileSystemProviderErrorCode.FileIsADirectory);
	}
	if (msg.includes('[ENOTDIR]')) {
		return createFileSystemProviderError(msg, FileSystemProviderErrorCode.FileNotADirectory);
	}
	if (msg.includes('[EACCES]')) {
		return createFileSystemProviderError(msg, FileSystemProviderErrorCode.NoPermissions);
	}
	return createFileSystemProviderError(msg, FileSystemProviderErrorCode.Unavailable);
}

export interface IAexusSshFileSystemProviderOptions {
	readonly cacheFreshTtlMs?: number;
	readonly cacheStaleTtlMs?: number;
	readonly activeWatchPollMs?: number;
	readonly idleWatchPollMs?: number;
	readonly idleThresholdMs?: number;
	readonly isFocused?: () => boolean;
	readonly now?: () => number;
}

export function computeWatchSignatureChange(
	prev: string | undefined,
	next: string | undefined,
	hasBaseline: boolean,
): FileChangeType | undefined {
	if (!hasBaseline || prev === next) {
		return undefined;
	}
	if (prev === undefined && next !== undefined) {
		return FileChangeType.ADDED;
	}
	if (prev !== undefined && next === undefined) {
		return FileChangeType.DELETED;
	}
	return FileChangeType.UPDATED;
}

interface ICacheEntry<T> {
	readonly value: T;
	readonly fetchedAt: number;
}

interface IWatchEntry {
	readonly resource: URI;
	readonly authority: string;
	readonly path: string;
	readonly key: string;
	readonly recursive: boolean;
}

function normalizeCachePath(rawPath: string | undefined): string {
	const p = rawPath || '/';
	return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

function makeCacheKey(authority: string, rawPath: string | undefined): string {
	return `${authority.toLowerCase()}\0${normalizeCachePath(rawPath)}`;
}

export class AexusSshFileSystemProvider extends Disposable implements
	IFileSystemProviderWithFileReadWriteCapability,
	IFileSystemProviderWithFileReadStreamCapability,
	IFileSystemProviderWithFileFolderCopyCapability {

	private static readonly STREAM_CHUNK_SIZE = 64 * 1024;
	private static readonly DEFAULT_CACHE_FRESH_TTL_MS = 2_000;
	private static readonly DEFAULT_CACHE_STALE_TTL_MS = 10_000;
	private static readonly DEFAULT_ACTIVE_WATCH_POLL_MS = 5_000;
	private static readonly DEFAULT_IDLE_WATCH_POLL_MS = 30_000;
	private static readonly DEFAULT_IDLE_THRESHOLD_MS = 30_000;
	private static readonly WATCH_BACKOFF_STEPS_MS = [5_000, 15_000, 30_000, 60_000] as const;
	private static readonly MAX_CACHE_ENTRIES = 2_000;

	readonly capabilities =
		FileSystemProviderCapabilities.FileReadWrite
		| FileSystemProviderCapabilities.FileReadStream
		| FileSystemProviderCapabilities.FileFolderCopy
		| FileSystemProviderCapabilities.PathCaseSensitive;

	readonly onDidChangeCapabilities = Event.None;

	private readonly _onDidChangeFile = this._register(new Emitter<readonly IFileChange[]>());
	readonly onDidChangeFile = this._onDidChangeFile.event;

	private readonly cacheFreshTtlMs: number;
	private readonly cacheStaleTtlMs: number;
	private readonly activeWatchPollMs: number;
	private readonly idleWatchPollMs: number;
	private readonly idleThresholdMs: number;
	private readonly isFocusedFn: () => boolean;
	private readonly nowFn: () => number;

	private readonly statCache = new Map<string, ICacheEntry<IStat>>();
	private readonly readdirCache = new Map<string, ICacheEntry<[string, FileType][]>>();
	private readonly statInFlight = new Map<string, Promise<IStat>>();
	private readonly readdirInFlight = new Map<string, Promise<[string, FileType][]>>();
	private mutationEpoch = 0;

	private nextWatchId = 1;
	private readonly watches = new Map<number, IWatchEntry>();
	private readonly watchSignatures = new Map<string, string | undefined>();
	private readonly initializedWatchKeys = new Set<string>();
	private watchPollTimer: ReturnType<typeof setTimeout> | undefined;
	private watchPollInFlight = false;
	private watchBackoffUntil = 0;
	private watchBackoffIndex = 0;
	private lastActivityAt: number;
	private windowFocused = true;

	constructor(
		private readonly backend: IAdeCloudHostBackendService,
		options?: IAexusSshFileSystemProviderOptions,
	) {
		super();
		this.cacheFreshTtlMs = options?.cacheFreshTtlMs ?? AexusSshFileSystemProvider.DEFAULT_CACHE_FRESH_TTL_MS;
		this.cacheStaleTtlMs = Math.max(this.cacheFreshTtlMs, options?.cacheStaleTtlMs ?? AexusSshFileSystemProvider.DEFAULT_CACHE_STALE_TTL_MS);
		this.activeWatchPollMs = options?.activeWatchPollMs ?? AexusSshFileSystemProvider.DEFAULT_ACTIVE_WATCH_POLL_MS;
		this.idleWatchPollMs = options?.idleWatchPollMs ?? AexusSshFileSystemProvider.DEFAULT_IDLE_WATCH_POLL_MS;
		this.idleThresholdMs = options?.idleThresholdMs ?? AexusSshFileSystemProvider.DEFAULT_IDLE_THRESHOLD_MS;
		this.nowFn = options?.now ?? (() => Date.now());
		this.lastActivityAt = this.nowFn();

		if (options?.isFocused) {
			this.isFocusedFn = options.isFocused;
		} else {
			this.windowFocused = typeof mainWindow.document !== 'undefined' && typeof mainWindow.document.hasFocus === 'function' ? mainWindow.document.hasFocus() : true;
			if (typeof mainWindow.addEventListener === 'function') {
				const onFocus = () => {
					this.windowFocused = true;
					this.touchActivity();
					this.rescheduleWatchPollIfNeeded();
				};
				const onBlur = () => {
					this.windowFocused = false;
					this.clearWatchPollTimer();
				};
				mainWindow.addEventListener('focus', onFocus);
				mainWindow.addEventListener('blur', onBlur);
				this._register(toDisposable(() => {
					mainWindow.removeEventListener('focus', onFocus);
					mainWindow.removeEventListener('blur', onBlur);
				}));
			}
			this.isFocusedFn = () => {
				if (typeof mainWindow.document !== 'undefined' && mainWindow.document.hidden) {
					return false;
				}
				return this.windowFocused;
			};
		}

		this._register(toDisposable(() => {
			this.clearWatchPollTimer();
			this.watches.clear();
			this.watchSignatures.clear();
			this.initializedWatchKeys.clear();
		}));
	}

	private touchActivity(): void {
		this.lastActivityAt = this.nowFn();
	}

	private getWatchPollIntervalMs(): number {
		const focused = this.isFocusedFn();
		const idleMs = this.nowFn() - this.lastActivityAt;
		if (!focused || idleMs >= this.idleThresholdMs) {
			return this.idleWatchPollMs;
		}
		return this.activeWatchPollMs;
	}

	private clearWatchPollTimer(): void {
		if (this.watchPollTimer !== undefined) {
			clearTimeout(this.watchPollTimer);
			this.watchPollTimer = undefined;
		}
	}

	private scheduleWatchPoll(): void {
		if (this.watchPollTimer !== undefined || this.watches.size === 0 || !this.backend.remoteBatchProbe) {
			return;
		}
		if (!this.isFocusedFn()) {
			return;
		}
		const now = this.nowFn();
		const backoffDelay = Math.max(0, this.watchBackoffUntil - now);
		const delay = Math.max(this.getWatchPollIntervalMs(), backoffDelay);
		this.watchPollTimer = setTimeout(() => {
			this.watchPollTimer = undefined;
			if (!this.isFocusedFn()) {
				return;
			}
			void this.pollWatchedResourcesNow().finally(() => {
				if (this.watches.size > 0) {
					this.scheduleWatchPoll();
				}
			});
		}, delay);
	}

	private rescheduleWatchPollIfNeeded(): void {
		if (this.watches.size === 0 || !this.backend.remoteBatchProbe) {
			return;
		}
		this.clearWatchPollTimer();
		this.scheduleWatchPoll();
	}

	watch(resource: URI, opts: IWatchOptions): IDisposable {
		if (!this.backend.remoteBatchProbe) {
			return Disposable.None;
		}
		const id = this.nextWatchId++;
		const normPath = normalizeCachePath(resource.path);
		const key = makeCacheKey(resource.authority, normPath);
		this.watches.set(id, {
			resource,
			authority: resource.authority,
			path: normPath,
			key,
			recursive: Boolean(opts.recursive),
		});
		this.scheduleWatchPoll();
		return toDisposable(() => {
			const removed = this.watches.get(id);
			this.watches.delete(id);
			if (removed) {
				let stillWatched = false;
				for (const w of this.watches.values()) {
					if (w.key === removed.key) {
						stillWatched = true;
						break;
					}
				}
				if (!stillWatched) {
					this.watchSignatures.delete(removed.key);
					this.initializedWatchKeys.delete(removed.key);
				}
			}
			if (this.watches.size === 0) {
				this.clearWatchPollTimer();
			}
		});
	}

	async pollWatchedResourcesNow(): Promise<void> {
		if (this.watchPollInFlight || this.watches.size === 0 || !this.backend.remoteBatchProbe) {
			return;
		}
		if (this.nowFn() < this.watchBackoffUntil) {
			return;
		}
		this.watchPollInFlight = true;
		try {
			const byHost = new Map<string, { readonly authority: string; readonly entriesByPath: Map<string, IWatchEntry> }>();
			for (const entry of this.watches.values()) {
				const hostKey = entry.authority.toLowerCase();
				let group = byHost.get(hostKey);
				if (!group) {
					group = { authority: entry.authority, entriesByPath: new Map() };
					byHost.set(hostKey, group);
				}
				if (!group.entriesByPath.has(entry.path)) {
					group.entriesByPath.set(entry.path, entry);
				}
			}

			const allChanges: IFileChange[] = [];
			let resourceLimitHit = false;
			await Promise.all([...byHost.values()].map(async group => {
				const filePaths = [...group.entriesByPath.keys()];
				if (filePaths.length === 0) {
					return;
				}
				try {
					const probe = await this.backend.remoteBatchProbe!(group.authority, { filePaths });
					this.watchBackoffIndex = 0;
					this.watchBackoffUntil = 0;
					if (this._store.isDisposed) {
						return;
					}
					const activeWatchKeys = new Set<string>();
					for (const w of this.watches.values()) {
						activeWatchKeys.add(w.key);
					}
					for (const fp of filePaths) {
						const entry = group.entriesByPath.get(fp);
						if (!entry || !activeWatchKeys.has(entry.key)) {
							continue;
						}
						const sigFromProbe = probe.fileSignature?.[fp];
						const mtimeFromProbe = probe.fileMtime[fp];
						const nextSig = sigFromProbe ?? (mtimeFromProbe !== undefined ? String(mtimeFromProbe) : undefined);
						const hasBaseline = this.initializedWatchKeys.has(entry.key);
						const prevSig = this.watchSignatures.get(entry.key);
						const changeType = computeWatchSignatureChange(prevSig, nextSig, hasBaseline);
						this.watchSignatures.set(entry.key, nextSig);
						this.initializedWatchKeys.add(entry.key);
						if (changeType !== undefined) {
							this.invalidateCacheFor(entry.resource, changeType === FileChangeType.DELETED);
							allChanges.push({ type: changeType, resource: entry.resource });
						}
					}
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					if (/\b(?:EAGAIN|ENOMEM)\b|circuit breaker|cannot allocate memory|resource temporarily unavailable/i.test(msg)) {
						resourceLimitHit = true;
					}
					// Transient SSH probe failure: keep existing baseline and retry on next heartbeat
				}
			}));

			if (resourceLimitHit) {
				const steps = AexusSshFileSystemProvider.WATCH_BACKOFF_STEPS_MS;
				const delay = steps[Math.min(this.watchBackoffIndex, steps.length - 1)];
				this.watchBackoffIndex = Math.min(this.watchBackoffIndex + 1, steps.length - 1);
				this.watchBackoffUntil = this.nowFn() + delay;
			}

			if (!this._store.isDisposed && allChanges.length > 0) {
				this._onDidChangeFile.fire(allChanges);
			}
		} finally {
			this.watchPollInFlight = false;
		}
	}

	private evictIfNeeded<T>(cache: Map<string, ICacheEntry<T>>): void {
		if (cache.size <= AexusSshFileSystemProvider.MAX_CACHE_ENTRIES) {
			return;
		}
		const toDelete = cache.size - AexusSshFileSystemProvider.MAX_CACHE_ENTRIES;
		let count = 0;
		for (const k of cache.keys()) {
			cache.delete(k);
			if (++count >= toDelete) {
				break;
			}
		}
	}

	private invalidateCacheFor(resource: URI, includeDescendants = false): void {
		this.mutationEpoch++;
		const auth = resource.authority.toLowerCase();
		const normPath = normalizeCachePath(resource.path);
		const exactKey = `${auth}\0${normPath}`;
		this.statCache.delete(exactKey);
		this.readdirCache.delete(exactKey);
		this.statInFlight.delete(exactKey);
		this.readdirInFlight.delete(exactKey);

		const parentPath = normPath === '/' ? '/' : normalizeCachePath(posix.dirname(normPath));
		const parentKey = `${auth}\0${parentPath}`;
		this.statCache.delete(parentKey);
		this.readdirCache.delete(parentKey);
		this.statInFlight.delete(parentKey);
		this.readdirInFlight.delete(parentKey);

		if (includeDescendants) {
			const prefix = normPath === '/' ? `${auth}\0/` : `${auth}\0${normPath}/`;
			for (const k of [...this.statCache.keys()]) {
				if (k.startsWith(prefix)) {
					this.statCache.delete(k);
				}
			}
			for (const k of [...this.readdirCache.keys()]) {
				if (k.startsWith(prefix)) {
					this.readdirCache.delete(k);
				}
			}
			for (const k of [...this.statInFlight.keys()]) {
				if (k.startsWith(prefix)) {
					this.statInFlight.delete(k);
				}
			}
			for (const k of [...this.readdirInFlight.keys()]) {
				if (k.startsWith(prefix)) {
					this.readdirInFlight.delete(k);
				}
			}
		}
	}

	private fetchStatSingleflight(key: string, resource: URI): Promise<IStat> {
		const existing = this.statInFlight.get(key);
		if (existing) {
			return existing;
		}
		const epoch = this.mutationEpoch;
		const promise = (async () => {
			try {
				const res = await this.backend.remoteStat(resource.authority, resource.path || '/');
				const stat: IStat = {
					type: toVsFileType(res.type),
					ctime: res.ctime,
					mtime: res.mtime,
					size: res.size,
					permissions: res.readonly ? FilePermission.Readonly : undefined,
				};
				if (this.mutationEpoch === epoch) {
					this.statCache.set(key, { value: stat, fetchedAt: this.nowFn() });
					this.evictIfNeeded(this.statCache);
				}
				return stat;
			} catch (err) {
				throw mapRemoteFsError(err);
			}
		})();
		this.statInFlight.set(key, promise);
		promise.finally(() => {
			if (this.statInFlight.get(key) === promise) {
				this.statInFlight.delete(key);
			}
		}).catch(() => undefined);
		return promise;
	}

	private fetchReaddirSingleflight(key: string, resource: URI): Promise<[string, FileType][]> {
		const existing = this.readdirInFlight.get(key);
		if (existing) {
			return existing;
		}
		const epoch = this.mutationEpoch;
		const promise = (async () => {
			try {
				const entries = await this.backend.remoteReadDir(resource.authority, resource.path || '/');
				const mapped: [string, FileType][] = entries.map(entry => [entry.name, toVsFileType(entry.type)]);
				if (this.mutationEpoch === epoch) {
					this.readdirCache.set(key, { value: mapped, fetchedAt: this.nowFn() });
					this.evictIfNeeded(this.readdirCache);
				}
				return mapped;
			} catch (err) {
				throw mapRemoteFsError(err);
			}
		})();
		this.readdirInFlight.set(key, promise);
		promise.finally(() => {
			if (this.readdirInFlight.get(key) === promise) {
				this.readdirInFlight.delete(key);
			}
		}).catch(() => undefined);
		return promise;
	}

	async stat(resource: URI): Promise<IStat> {
		this.touchActivity();
		const key = makeCacheKey(resource.authority, resource.path);
		const cached = this.statCache.get(key);
		if (cached) {
			const age = this.nowFn() - cached.fetchedAt;
			if (age <= this.cacheFreshTtlMs) {
				return cached.value;
			}
			if (age <= this.cacheStaleTtlMs) {
				void this.fetchStatSingleflight(key, resource).catch(() => undefined);
				return cached.value;
			}
		}
		return this.fetchStatSingleflight(key, resource);
	}

	async readdir(resource: URI): Promise<[string, FileType][]> {
		this.touchActivity();
		const key = makeCacheKey(resource.authority, resource.path);
		const cached = this.readdirCache.get(key);
		if (cached) {
			const age = this.nowFn() - cached.fetchedAt;
			if (age <= this.cacheFreshTtlMs) {
				return cached.value.map(([n, t]) => [n, t]);
			}
			if (age <= this.cacheStaleTtlMs) {
				void this.fetchReaddirSingleflight(key, resource).catch(() => undefined);
				return cached.value.map(([n, t]) => [n, t]);
			}
		}
		const result = await this.fetchReaddirSingleflight(key, resource);
		return result.map(([n, t]) => [n, t]);
	}

	async mkdir(resource: URI): Promise<void> {
		this.touchActivity();
		try {
			await this.backend.remoteMkdir(resource.authority, resource.path);
			this.invalidateCacheFor(resource, false);
			this._onDidChangeFile.fire([{ type: FileChangeType.ADDED, resource }]);
		} catch (err) {
			throw mapRemoteFsError(err);
		}
	}

	async readFile(resource: URI): Promise<Uint8Array> {
		this.touchActivity();
		try {
			const buf = await this.backend.remoteReadFile(resource.authority, resource.path);
			return toUint8Array(buf);
		} catch (err) {
			throw mapRemoteFsError(err);
		}
	}

	readFileStream(resource: URI, opts: IFileReadStreamOptions, token: CancellationToken): ReadableStreamEvents<Uint8Array> {
		this.touchActivity();
		const stream = newWriteableStream<Uint8Array>(data => VSBuffer.concat(data.map(d => VSBuffer.wrap(d))).buffer);
		const chunkSize = AexusSshFileSystemProvider.STREAM_CHUNK_SIZE;

		void (async () => {
			try {
				let offset = Math.max(0, opts.position ?? 0);
				let remaining = opts.length !== undefined ? Math.max(0, opts.length) : undefined;
				let totalBytesRead = 0;

				if (this.backend.remoteReadFileChunk) {
					while (!token.isCancellationRequested) {
						if (remaining !== undefined && remaining <= 0) {
							break;
						}
						const toRead = remaining !== undefined ? Math.min(chunkSize, remaining) : chunkSize;
						const { data, eof } = await this.backend.remoteReadFileChunk(resource.authority, resource.path, offset, toRead);
						if (token.isCancellationRequested) {
							break;
						}
						const bytes = toUint8Array(data);
						if (bytes.byteLength > 0) {
							totalBytesRead += bytes.byteLength;
							if (typeof opts.limits?.size === 'number' && totalBytesRead > opts.limits.size) {
								stream.error(createFileSystemProviderError(
									`File exceeds maximum size limit (${opts.limits.size} bytes)`,
									FileSystemProviderErrorCode.FileTooLarge,
								));
								stream.end();
								return;
							}
							await stream.write(bytes);
							offset += bytes.byteLength;
							if (remaining !== undefined) {
								remaining -= bytes.byteLength;
							}
						}
						if (eof || bytes.byteLength === 0) {
							break;
						}
					}
					stream.end();
					return;
				}

				// Fallback when backend stub only implements remoteReadFile: emit in 64KB chunks
				const full = await this.backend.remoteReadFile(resource.authority, resource.path);
				if (token.isCancellationRequested) {
					stream.end();
					return;
				}
				const raw = toUint8Array(full);
				const start = Math.min(offset, raw.byteLength);
				const end = remaining !== undefined ? Math.min(start + remaining, raw.byteLength) : raw.byteLength;
				const totalSliceLen = end - start;
				if (typeof opts.limits?.size === 'number' && totalSliceLen > opts.limits.size) {
					stream.error(createFileSystemProviderError(
						`File exceeds maximum size limit (${opts.limits.size} bytes)`,
						FileSystemProviderErrorCode.FileTooLarge,
					));
					stream.end();
					return;
				}
				for (let pos = start; pos < end && !token.isCancellationRequested; pos += chunkSize) {
					const sliceEnd = Math.min(pos + chunkSize, end);
					await stream.write(raw.subarray(pos, sliceEnd));
				}
				stream.end();
			} catch (err) {
				stream.error(mapRemoteFsError(err));
				stream.end();
			}
		})();

		return stream;
	}

	async writeFile(resource: URI, content: Uint8Array, opts: IFileWriteOptions): Promise<void> {
		this.touchActivity();
		try {
			await this.backend.remoteWriteFile(resource.authority, resource.path, VSBuffer.wrap(content), {
				create: opts.create,
				overwrite: opts.overwrite,
			});
			this.invalidateCacheFor(resource, false);
			this._onDidChangeFile.fire([{ type: FileChangeType.UPDATED, resource }]);
		} catch (err) {
			throw mapRemoteFsError(err);
		}
	}

	async delete(resource: URI, opts: IFileDeleteOptions): Promise<void> {
		this.touchActivity();
		try {
			await this.backend.remoteDelete(resource.authority, resource.path, opts.recursive);
			this.invalidateCacheFor(resource, opts.recursive);
			this._onDidChangeFile.fire([{ type: FileChangeType.DELETED, resource }]);
		} catch (err) {
			throw mapRemoteFsError(err);
		}
	}

	async rename(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
		this.touchActivity();
		try {
			if (from.authority.toLowerCase() !== to.authority.toLowerCase()) {
				await this.copy(from, to, opts);
				await this.delete(from, { recursive: true, useTrash: false, atomic: false });
				return;
			}
			await this.backend.remoteRename(from.authority, from.path, to.path, opts.overwrite);
			this.invalidateCacheFor(from, true);
			this.invalidateCacheFor(to, true);
			this._onDidChangeFile.fire([
				{ type: FileChangeType.DELETED, resource: from },
				{ type: FileChangeType.ADDED, resource: to },
			]);
		} catch (err) {
			throw mapRemoteFsError(err);
		}
	}

	async copy(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
		this.touchActivity();
		try {
			if (from.authority.toLowerCase() !== to.authority.toLowerCase()) {
				if (this.backend.remoteCrossHostCopy) {
					const srcStat = await this.stat(from);
					if (srcStat.type === FileType.Directory) {
						await this.backend.remoteCrossHostCopy(from.authority, from.path, to.authority, to.path, opts.overwrite);
						this.invalidateCacheFor(to, true);
						this._onDidChangeFile.fire([{ type: FileChangeType.ADDED, resource: to }]);
						return;
					}
				}
				const bytes = await this.readFile(from);
				await this.writeFile(to, bytes, { create: true, overwrite: opts.overwrite, unlock: false, atomic: false });
				return;
			}
			await this.backend.remoteCopy(from.authority, from.path, to.path, opts.overwrite);
			this.invalidateCacheFor(to, true);
			this._onDidChangeFile.fire([{ type: FileChangeType.ADDED, resource: to }]);
		} catch (err) {
			throw mapRemoteFsError(err);
		}
	}

	notifyExternalChanges(resources: readonly URI[]): void {
		if (resources.length === 0) {
			return;
		}
		for (const resource of resources) {
			this.invalidateCacheFor(resource, true);
		}
		this._onDidChangeFile.fire(resources.map(resource => ({ type: FileChangeType.UPDATED, resource })));
	}
}

class AexusSshGitHeadContentProvider implements ITextModelContentProvider {
	constructor(
		private readonly backend: IAdeCloudHostBackendService,
		private readonly modelService: IModelService,
		private readonly languageService: ILanguageService,
	) { }

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		const params = new URLSearchParams(resource.query);
		const rootPath = params.get('root') || '/';
		const relPath = params.get('rel') || resource.path.replace(/^\/+/, '');
		let content = '';
		let fetchOk = false;
		try {
			content = await this.backend.remoteGitShowHead(resource.authority, rootPath, relPath);
			fetchOk = true;
		} catch {
			fetchOk = false;
		}
		const live = this.modelService.getModel(resource);
		if (live && !live.isDisposed()) {
			if (fetchOk) {
				live.setValue(content);
			}
			return live;
		}
		const langSelection = this.languageService.createByFilepathOrFirstLine(URI.file(resource.path));
		return this.modelService.createModel(fetchOk ? content : '', langSelection, resource, false);
	}
}

export class AdeCloudHostWorkbenchContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeCloudHostFileSystem';

	constructor(
		@IFileService fileService: IFileService,
		@ILabelService labelService: ILabelService,
		@ITextModelService textModelService: ITextModelService,
		@IModelService modelService: IModelService,
		@ILanguageService languageService: ILanguageService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const backend = instantiationService.invokeFunction(accessor => tryGetOptional<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService));
		this._register(labelService.registerFormatter({
			scheme: AEXUS_SSH_SCHEME,
			formatting: {
				label: '${path}',
				separator: '/',
				tildify: false,
				normalizeDriveLetter: false,
				workspaceSuffix: 'Cloud SSH',
				authorityPrefix: '${authority}:',
			},
		}));
		if (!backend) {
			return;
		}
		const provider = this._register(new AexusSshFileSystemProvider(backend));
		this._register(fileService.registerProvider(AEXUS_SSH_SCHEME, provider));
		this._register(CommandsRegistry.registerCommand('aexus.ade.cloudProjectDidMutate', (_accessor, rawProjectUri?: unknown) => {
			let projectUri: URI | undefined;
			if (URI.isUri(rawProjectUri)) {
				projectUri = rawProjectUri;
			} else if (typeof rawProjectUri === 'string' && rawProjectUri.trim()) {
				try {
					projectUri = URI.parse(rawProjectUri);
				} catch {
					projectUri = undefined;
				}
			}
			if (!projectUri || projectUri.scheme !== AEXUS_SSH_SCHEME) {
				return;
			}
			const projAuth = projectUri.authority.toLowerCase();
			const projPath = (projectUri.path || '/').replace(/\/+$/, '');
			const changed: URI[] = [projectUri];
			for (const model of modelService.getModels()) {
				const u = model.uri;
				if (u.scheme !== AEXUS_SSH_SCHEME || u.authority.toLowerCase() !== projAuth) {
					continue;
				}
				const modelPath = (u.path || '/').replace(/\/+$/, '');
				if (!projPath || modelPath === projPath || modelPath.startsWith(`${projPath}/`)) {
					changed.push(u);
				}
			}
			provider.notifyExternalChanges(changed);
		}));
		this._register(textModelService.registerTextModelContentProvider(
			AEXUS_SSH_GIT_HEAD_SCHEME,
			new AexusSshGitHeadContentProvider(backend, modelService, languageService),
		));
	}
}

function tryGetOptional<T>(accessor: ServicesAccessor, id: { (...args: unknown[]): unknown; toString(): string }): T | undefined {
	try {
		return accessor.get(id as never);
	} catch {
		return undefined;
	}
}

export async function promptQuickUpsertCloudHost(
	accessor: ServicesAccessor,
	existing?: IAdeCloudHost,
): Promise<IAdeCloudHost | undefined> {
	const quickInput = accessor.get(IQuickInputService);
	const backend = tryGetOptional<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);
	const dialogs = tryGetOptional<IFileDialogService>(accessor, IFileDialogService);
	if (!backend) {
		return undefined;
	}

	const rawTarget = await quickInput.input({
		title: existing
			? localize('adeEditCloudHostTitle', "Edit Cloud Host: {0}", existing.name)
			: localize('adeNewCloudHostTitle', "Add Cloud Host (SSH)"),
		prompt: localize('adeCloudHostTargetPrompt', "Enter SSH target (e.g. ubuntu@203.0.113.10 or user@host:2222)"),
		value: existing ? formatCloudHostTargetLabel(existing) : '',
		placeHolder: 'ubuntu@203.0.113.10:22',
		ignoreFocusLost: true,
		validateInput: async val => val.trim() ? undefined : localize('adeCloudHostTargetReq', "SSH host address is required."),
	});
	if (!rawTarget?.trim()) {
		return undefined;
	}

	let parsedUser = existing?.user;
	let parsedHost = rawTarget.trim();
	let parsedPort = existing?.port ?? 22;
	if (parsedHost.includes('@')) {
		const idx = parsedHost.lastIndexOf('@');
		parsedUser = parsedHost.slice(0, idx).trim() || undefined;
		parsedHost = parsedHost.slice(idx + 1).trim();
	}
	const portMatch = /^([^:]+):(\d+)$/.exec(parsedHost);
	if (portMatch) {
		parsedHost = portMatch[1].trim();
		parsedPort = Number(portMatch[2]);
	}

	const nameVal = await quickInput.input({
		title: localize('adeCloudHostNameStepTitle', "Cloud Host Display Name & Alias"),
		prompt: localize('adeCloudHostNamePrompt', "Friendly name / SSH alias for this Cloud Host"),
		value: existing?.name ?? parsedHost,
		ignoreFocusLost: true,
		validateInput: async val => val.trim() ? undefined : localize('adeCloudHostNameReq', "Display name is required."),
	});
	if (!nameVal?.trim()) {
		return undefined;
	}

	const osPick = await quickInput.pick<{ label: string; os: AdeCloudHostOs }>([
		{ label: 'Linux', os: 'linux' },
		{ label: 'macOS', os: 'macos' },
		{ label: 'Windows (OpenSSH / PowerShell)', os: 'windows' },
	], {
		title: localize('adeCloudHostOsTitle', "Cloud Host Operating System"),
		placeHolder: localize('adeCloudHostOsPlaceholder', "Select the remote operating system"),
	});
	if (!osPick) {
		return undefined;
	}

	let identityFile = existing?.identityFile ?? '';
	const keyChoice = await quickInput.pick<{ label: string; mode: 'default' | 'browse' | 'manual' }>([
		{
			label: identityFile
				? localize('adeCloudHostKeepKey', "Keep SSH Key ({0})", identityFile)
				: localize('adeCloudHostDefaultKey', "Use Default SSH Agent / ~/.ssh Key"),
			mode: 'default',
		},
		{
			label: localize('adeCloudHostBrowseKey', "Browse SSH Private Key File..."),
			mode: 'browse',
		},
		{
			label: localize('adeCloudHostManualKey', "Enter Private Key Path or ProxyJump..."),
			mode: 'manual',
		},
	], {
		title: localize('adeCloudHostAuthTitle', "SSH Key & Jump Host (Optional)"),
	});
	if (!keyChoice) {
		return undefined;
	}

	let proxyJump = existing?.proxyJump;
	if (keyChoice.mode === 'browse' && dialogs) {
		const homeUri = await dialogs.defaultFolderPath(Schemas.file);
		const pickedKey = await dialogs.showOpenDialog({
			title: localize('adeSelectSshKeyTitle', "Select SSH Private Key"),
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: false,
			defaultUri: homeUri ? joinPath(homeUri, '.ssh') : undefined,
		});
		if (pickedKey?.[0]) {
			identityFile = pickedKey[0].fsPath;
		}
	} else if (keyChoice.mode === 'manual') {
		const manualKey = await quickInput.input({
			title: localize('adeCloudHostManualKeyTitle', "SSH Private Key Path (Optional)"),
			prompt: localize('adeCloudHostManualKeyPrompt', "Path to private key (e.g. ~/.ssh/id_ed25519), or leave empty for default"),
			value: identityFile,
			placeHolder: '~/.ssh/id_ed25519',
			ignoreFocusLost: true,
		});
		if (manualKey === undefined) {
			return undefined;
		}
		identityFile = manualKey.trim();

		const manualJump = await quickInput.input({
			title: localize('adeCloudHostJumpTitle', "ProxyJump Bastion Host (Optional)"),
			prompt: localize('adeCloudHostJumpPrompt', "Optional jump host alias or user@bastion, or leave empty"),
			value: proxyJump ?? '',
			ignoreFocusLost: true,
		});
		if (manualJump === undefined) {
			return undefined;
		}
		proxyJump = manualJump.trim() || undefined;
	}

	const smartDefaultGuess = osPick.os === 'windows'
		? (parsedUser ? `/C:/Users/${parsedUser}` : '/C:/Users')
		: (osPick.os === 'macos'
			? (parsedUser ? `/Users/${parsedUser}` : '/Users')
			: (parsedUser === 'root' ? '/root' : (parsedUser ? `/home/${parsedUser}` : '/')));
	const defaultDir = await quickInput.input({
		title: localize('adeCloudHostDefaultDirTitle', "Default Remote Project Directory (Optional)"),
		prompt: localize('adeCloudHostDefaultDirPrompt', "Default starting folder when browsing projects on this host (leave blank to auto-detect home)"),
		value: existing?.defaultDirectory ?? smartDefaultGuess,
		ignoreFocusLost: true,
	});
	if (defaultDir === undefined) {
		return undefined;
	}

	return backend.upsertHost({
		id: existing?.id,
		name: nameVal.trim(),
		alias: existing?.alias ?? nameVal.trim(),
		hostName: parsedHost,
		user: parsedUser,
		port: parsedPort,
		os: osPick.os,
		identityFile,
		proxyJump,
		defaultDirectory: defaultDir.trim() || undefined,
	});
}

export async function browseRemoteFolderOnCloudHost(
	accessor: ServicesAccessor,
	host: IAdeCloudHost,
): Promise<URI | undefined> {
	const result = await browseRemoteFolderOnCloudHostWithBack(accessor, host, false);
	return result === 'switch-host' ? undefined : result;
}

async function browseRemoteFolderOnCloudHostWithBack(
	accessor: ServicesAccessor,
	host: IAdeCloudHost,
	allowSwitchHost: boolean,
): Promise<URI | 'switch-host' | undefined> {
	const quickInput = accessor.get(IQuickInputService);
	const notifications = tryGetOptional<INotificationService>(accessor, INotificationService);
	const backend = tryGetOptional<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);
	if (!backend) {
		return undefined;
	}

	type BrowseActionItem = IQuickPickItem & {
		readonly action: 'select-current' | 'select-path' | 'select-recent' | 'enter-dir' | 'parent' | 'mkdir-and-enter' | 'mkdir-and-select' | 'switch-host' | 'show-dot-folders' | 'loading';
		readonly targetPath?: string;
	};

	let hostOs: AdeCloudHostOs = host.os;
	let discoveredHome: string | undefined = host.lastTestStatus?.remoteHome ?? guessRemoteUserHomeDirectory(hostOs, host.user);
	let showDotFolders = false;

	const dirCache = new Map<string, readonly IAdeRemoteDirEntry[]>();
	const dirErrors = new Map<string, string>();

	const addAsProjectInlineBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.check),
		tooltip: localize('adeCloudAddSubfolderDirectlyTooltip', "Add This Folder as Project Workspace"),
	};
	const toggleDotBtn = (): IQuickInputButton => ({
		iconClass: ThemeIcon.asClassName(showDotFolders ? Codicon.eye : Codicon.eyeClosed),
		tooltip: showDotFolders
			? localize('adeCloudHideDotFoldersTooltip', "Hide Hidden (.dot) Folders")
			: localize('adeCloudShowDotFoldersTooltip', "Show Hidden (.dot) Folders"),
	});
	const newFolderHeaderBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.newFolder),
		tooltip: localize('adeCloudNewFolderHeaderTooltip', "Create New Folder in Current Path"),
	};
	const refreshHeaderBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.refresh),
		tooltip: localize('adeCloudRefreshFoldersTooltip', "Refresh Remote Folders"),
	};
	const switchHostHeaderBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.arrowSwap),
		tooltip: localize('adeCloudSwitchHostHeaderTooltip', "Switch Host"),
	};

	const initialDir = resolveInitialCloudHostDirectory(host);
	const hadExplicitInitialDir = Boolean(
		(host.defaultDirectory?.trim() && !isShallowRemoteRootPath(host.defaultDirectory, hostOs))
		|| host.recentDirectories.some(d => d.trim() && !isShallowRemoteRootPath(d, hostOs))
		|| (host.lastTestStatus?.remoteHome?.trim() && !isShallowRemoteRootPath(host.lastTestStatus.remoteHome, hostOs)),
	);

	return new Promise<URI | 'switch-host' | undefined>(resolve => {
		const store = new DisposableStore();
		const qp = store.add(quickInput.createQuickPick<BrowseActionItem>({ useSeparators: true }));

		let settled = false;
		let suppressValueChange = false;
		let userHasEditedValue = false;
		let requestSeq = 0;
		let debounceTimer: ReturnType<typeof setTimeout> | undefined;

		const clearDebounce = () => {
			if (debounceTimer !== undefined) {
				clearTimeout(debounceTimer);
				debounceTimer = undefined;
			}
		};
		store.add({ dispose: clearDebounce });

		const finish = (outcome: URI | 'switch-host' | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			clearDebounce();
			qp.hide();
			store.dispose();
			resolve(outcome);
		};

		let currentParentHeaderBtn: IQuickInputButton | undefined;
		let currentHomeHeaderBtn: IQuickInputButton | undefined;
		let currentToggleDotBtn: IQuickInputButton | undefined;

		const resolveNormalizedHomeDir = (): string | undefined => {
			if (!discoveredHome?.trim()) {
				return undefined;
			}
			const norm = normalizeRemoteProjectPath(discoveredHome, hostOs);
			if (hostOs === 'windows' && norm === '/') {
				return undefined;
			}
			return norm;
		};

		const shortSepPath = (p: string): string => p.length <= 28 ? p : `…/${posix.basename(p) || p.slice(-20)}`;

		const updateHeaderButtons = (parsed?: ReturnType<typeof parseLiveRemotePathInput>) => {
			const state = parsed ?? parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
			const btns: IQuickInputButton[] = [];
			if (state.parentDir !== undefined || allowSwitchHost) {
				btns.push(quickInput.backButton);
			}
			if (state.parentDir !== undefined) {
				currentParentHeaderBtn = {
					iconClass: ThemeIcon.asClassName(Codicon.arrowUp),
					tooltip: state.parentDir === '/' && hostOs === 'windows'
						? localize('adeCloudParentDrivesHeaderTooltip', "Parent Folder · All Drives (/)")
						: localize('adeCloudParentHeaderTooltip', "Parent Folder · Up to {0}", shortSepPath(state.parentDir)),
				};
				btns.push(currentParentHeaderBtn);
			} else {
				currentParentHeaderBtn = undefined;
			}
			const homeDir = resolveNormalizedHomeDir();
			if (homeDir && state.browseDir !== homeDir) {
				currentHomeHeaderBtn = {
					iconClass: ThemeIcon.asClassName(Codicon.home),
					tooltip: localize('adeCloudHomeHeaderTooltip', "Go to Home Folder ({0})", shortSepPath(homeDir)),
				};
				btns.push(currentHomeHeaderBtn);
			} else {
				currentHomeHeaderBtn = undefined;
			}
			currentToggleDotBtn = toggleDotBtn();
			btns.push(currentToggleDotBtn, newFolderHeaderBtn, refreshHeaderBtn);
			if (allowSwitchHost) {
				btns.push(switchHostHeaderBtn);
			}
			qp.buttons = btns;
		};

		const setInputValueProgrammatically = (nextVal: string, selectionRange?: readonly [number, number]) => {
			suppressValueChange = true;
			try {
				qp.value = nextVal;
				qp.valueSelection = selectionRange ?? [nextVal.length, nextVal.length];
			} finally {
				suppressValueChange = false;
			}
		};

		const warmParentCache = (parentDir: string | undefined) => {
			if (!parentDir || dirCache.has(parentDir) || dirErrors.has(parentDir)) {
				return;
			}
			void backend.remoteReadDir(host.alias, parentDir).then(
				entries => {
					if (!settled) {
						dirCache.set(parentDir, entries);
					}
				},
				() => { /* ignore background prefetch error */ },
			);
		};

		const confirmAndFinishWithPath = async (rawTargetPath: string) => {
			const norm = normalizeRemoteProjectPath(rawTargetPath, hostOs);
			if (hostOs === 'windows' && norm === '/') {
				qp.validationMessage = localize('adeCloudPickWinDriveValidation', "Please select a Windows drive (e.g. /C:/) or folder first.");
				return;
			}
			// Avoid duplicate remoteStat when dirCache already confirms the directory (or its parent entry).
			let knownDirFromCache = dirCache.has(norm);
			if (!knownDirFromCache && norm !== '/') {
				const parentDir = posix.dirname(norm);
				const baseName = posix.basename(norm);
				const parentEntries = dirCache.get(parentDir);
				const cachedEntry = parentEntries?.find(e => e.name === baseName);
				if (cachedEntry?.type === 'directory') {
					knownDirFromCache = true;
				} else if (cachedEntry?.type === 'file') {
					qp.validationMessage = localize('adeCloudTargetIsFileValidation', "'{0}' is a file. Please select a folder.", norm);
					return;
				}
			}
			qp.busy = true;
			if (!knownDirFromCache) {
				try {
					const st = await backend.remoteStat(host.alias, norm);
					if (settled) {
						return;
					}
					if (st.type === 'file') {
						qp.busy = false;
						qp.validationMessage = localize('adeCloudTargetIsFileValidation', "'{0}' is a file. Please select a folder.", norm);
						return;
					}
				} catch (err) {
					if (settled) {
						return;
					}
					const msg = err instanceof Error ? err.message : String(err);
					if (msg.includes('[EISDIR]')) {
						// Directory confirmed
					} else if (msg.includes('[ENOTDIR]')) {
						qp.busy = false;
						qp.validationMessage = localize('adeCloudTargetIsFileValidation', "'{0}' is a file. Please select a folder.", norm);
						return;
					} else if (msg.includes('[ENOENT]')) {
						qp.busy = false;
						qp.validationMessage = localize('adeCloudFolderDoesNotExistValidation', "Folder '{0}' does not exist yet — select 'Create & Add as Project' below or edit the path.", norm);
						return;
					}
					// For offline/unimplemented stat stubs, allow confirming the normalized path directly.
				}
			}
			if (settled) {
				return;
			}
			await backend.recordRecentDirectory(host.id, norm);
			if (settled) {
				return;
			}
			finish(buildCloudProjectUri(host.alias, norm, hostOs));
		};

		const renderItemsForState = (rawInput: string) => {
			const parsed = parseLiveRemotePathInput(rawInput, hostOs, discoveredHome);
			updateHeaderButtons(parsed);
			const dirEntries = dirCache.get(parsed.browseDir) ?? [];
			const browseError = dirErrors.get(parsed.browseDir);
			const sepDirLabel = shortSepPath(parsed.browseDir);
			const parentRowDesc = parsed.parentDir !== undefined
				? (parsed.parentDir === '/' && hostOs === 'windows'
					? localize('adeCloudParentDrivesDesc', "Parent Folder · All Drives (/)")
					: localize('adeCloudParentFolderDesc', "Parent Folder · Up to {0}", shortSepPath(parsed.parentDir)))
				: '';

			const includeDots = showDotFolders || parsed.filterPrefix.startsWith('.');
			const isDirLoaded = dirCache.has(parsed.browseDir);
			const isDirLoading = !isDirLoaded && !browseError;
			const allDirs = dirEntries
				.filter(e => e.type === 'directory' && (includeDots || !e.name.startsWith('.')))
				.sort((a, b) => a.name.localeCompare(b.name));
			const hiddenDirCount = !includeDots
				? dirEntries.filter(e => e.type === 'directory' && e.name.startsWith('.')).length
				: 0;

			const makeDirItem = (sub: IAdeRemoteDirEntry, highlights?: { label?: { start: number; end: number }[] }): BrowseActionItem => {
				const joined = posix.join(parsed.browseDir, sub.name);
				const nextPath = parsed.browseDir.startsWith('//') && !joined.startsWith('//') ? `/${joined}` : joined;
				const isDriveItem = parsed.isWindowsDriveRoot && /^[A-Za-z]:$/.test(sub.name);
				return {
					label: `${sub.name}/`,
					description: isDriveItem ? localize('adeCloudWindowsDriveDesc', "Windows Drive ({0}\\)", sub.name) : nextPath,
					iconClass: ThemeIcon.asClassName(isDriveItem ? Codicon.vm : Codicon.folder),
					highlights,
					buttons: isDriveItem ? undefined : [addAsProjectInlineBtn],
					action: 'enter-dir',
					targetPath: nextPath,
				};
			};

			const items: (BrowseActionItem | IQuickPickSeparator)[] = [];
			const needle = parsed.filterPrefix.trim();

			if (needle) {
				const lowerNeedle = needle.toLowerCase().replace(/:$/, '');
				const matched: { entry: IAdeRemoteDirEntry; rank: number; ranges?: { start: number; end: number }[] }[] = [];
				const unmatched: IAdeRemoteDirEntry[] = [];

				for (const sub of allDirs) {
					const cleanSub = sub.name.replace(/:$/, '');
					const lowerName = sub.name.toLowerCase();
					const lowerClean = cleanSub.toLowerCase();
					if (lowerName === needle.toLowerCase() || lowerClean === lowerNeedle) {
						matched.push({ entry: sub, rank: 0, ranges: [{ start: 0, end: Math.min(sub.name.length, needle.length) }] });
					} else if (lowerName.startsWith(needle.toLowerCase()) || lowerClean.startsWith(lowerNeedle)) {
						matched.push({ entry: sub, rank: 1, ranges: [{ start: 0, end: Math.min(sub.name.length, needle.length) }] });
					} else {
						const subIdx = lowerName.indexOf(needle.toLowerCase());
						if (subIdx >= 0) {
							matched.push({ entry: sub, rank: 2, ranges: [{ start: subIdx, end: subIdx + needle.length }] });
						} else {
							const fuzzy = matchesFuzzy(needle, sub.name, true);
							if (fuzzy) {
								matched.push({ entry: sub, rank: 3, ranges: fuzzy });
							} else {
								unmatched.push(sub);
							}
						}
					}
				}
				matched.sort((a, b) => a.rank - b.rank || a.entry.name.localeCompare(b.entry.name));

				if (matched.length > 0) {
					items.push({
						type: 'separator',
						label: parsed.isWindowsDriveRoot
							? localize('adeCloudMatchingDrivesSep', "Matching Drives on {0}", host.name)
							: localize('adeCloudMatchingFoldersSep', "Matching Folders in {0}", sepDirLabel),
					});
					for (const m of matched) {
						items.push(makeDirItem(m.entry, m.ranges ? { label: m.ranges } : undefined));
					}
				}

				if (!parsed.isWindowsDriveRoot) {
					const exactDirExists = allDirs.some(d => d.name.toLowerCase() === needle.toLowerCase());
					items.push({
						type: 'separator',
						label: localize('adeCloudTargetActionsSep', "Target Path Actions"),
					});
					if (exactDirExists || browseError) {
						items.push({
							label: localize('adeCloudOpenTypedFolderItem', "Open This Folder: {0}", parsed.targetPath),
							description: localize('adeCloudAddAsProjectDesc', "Add {0}:{1} as Project Workspace", host.alias, parsed.targetPath),
							iconClass: ThemeIcon.asClassName(Codicon.folderOpened),
							action: 'select-path',
							targetPath: parsed.targetPath,
						});
					} else {
						items.push({
							label: localize('adeCloudCreateAndAddFolderItem', "Create & Add as Project: {0}", parsed.targetPath),
							description: localize('adeCloudCreateAndAddFolderDesc', "Create remote folder on {0} and open as workspace", host.alias),
							iconClass: ThemeIcon.asClassName(Codicon.check),
							action: 'mkdir-and-select',
							targetPath: parsed.targetPath,
						});
						items.push({
							label: localize('adeCloudCreateAndEnterFolderItem', "Create & Enter Folder: {0}/", parsed.targetPath),
							description: localize('adeCloudCreateAndEnterFolderDesc', "Create remote folder and continue browsing inside it"),
							iconClass: ThemeIcon.asClassName(Codicon.newFolder),
							action: 'mkdir-and-enter',
							targetPath: parsed.targetPath,
						});
					}
				}

				if (unmatched.length > 0 || parsed.parentDir !== undefined) {
					items.push({
						type: 'separator',
						label: parsed.isWindowsDriveRoot
							? localize('adeCloudOtherDrivesSep', "All Drives on {0}", host.name)
							: localize('adeCloudOtherFoldersInParentSep', "Other Folders in {0}", sepDirLabel),
					});
					if (parsed.parentDir !== undefined) {
						items.push({
							label: '..',
							description: parentRowDesc,
							iconClass: ThemeIcon.asClassName(Codicon.arrowUp),
							action: 'parent',
							targetPath: parsed.parentDir,
						});
					}
					for (const sub of unmatched) {
						items.push(makeDirItem(sub));
					}
				}
			} else {
				if (!parsed.isWindowsDriveRoot && !browseError) {
					items.push({
						label: localize('adeCloudUseCurrentFolder', "Open This Folder: {0}", parsed.browseDir),
						description: localize('adeCloudAddAsProjectDesc', "Add {0}:{1} as Project Workspace", host.alias, parsed.browseDir),
						iconClass: ThemeIcon.asClassName(Codicon.folderOpened),
						action: 'select-current',
						targetPath: parsed.browseDir,
					});
				} else if (!parsed.isWindowsDriveRoot && browseError) {
					items.push({
						label: localize('adeCloudUseTypedPathOffline', "Open This Folder: {0}", parsed.browseDir),
						description: localize('adeCloudOfflineFolderHint', "Live listing unavailable ({0}) — add path directly or edit above", browseError.slice(0, 64)),
						iconClass: ThemeIcon.asClassName(Codicon.folderOpened),
						action: 'select-path',
						targetPath: parsed.browseDir,
					});
				}

				items.push({
					type: 'separator',
					label: parsed.isWindowsDriveRoot
						? localize('adeCloudWindowsDrivesSep', "Drives on {0}", host.name)
						: localize('adeCloudSubfoldersSep', "Folders in {0}", sepDirLabel),
				});

				if (parsed.parentDir !== undefined) {
					items.push({
						label: '..',
						description: parentRowDesc,
						iconClass: ThemeIcon.asClassName(Codicon.arrowUp),
						action: 'parent',
						targetPath: parsed.parentDir,
					});
				}

				if (isDirLoading) {
					items.push({
						label: localize('adeCloudLoadingSubfolders', "Loading folders in {0}...", sepDirLabel),
						description: localize('adeCloudLoadingSubfoldersDesc', "Connecting to {0} via SSH", host.alias),
						iconClass: ThemeIcon.asClassName(ThemeIcon.modify(Codicon.loading, 'spin')),
						action: 'loading',
					});
				} else {
					for (const sub of allDirs) {
						items.push(makeDirItem(sub));
					}
					if (!browseError && allDirs.length === 0 && hiddenDirCount > 0 && !showDotFolders) {
						items.push({
							label: localize('adeCloudShowHiddenSubfolders', "Show {0} hidden (.dot) folder(s)...", hiddenDirCount),
							description: localize('adeCloudShowHiddenSubfoldersDesc', "Only hidden folders exist inside {0}", sepDirLabel),
							iconClass: ThemeIcon.asClassName(Codicon.eye),
							action: 'show-dot-folders',
						});
					}
				}

				if (host.recentDirectories.length > 0) {
					items.push({ type: 'separator', label: localize('adeCloudRecentFoldersSep', "Recent & Migrated VS Code Folders") });
					for (const recPath of host.recentDirectories) {
						if (recPath === parsed.browseDir) {
							continue;
						}
						items.push({
							label: basename(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: host.alias, path: recPath })) || recPath,
							description: `${host.alias}:${recPath}`,
							iconClass: ThemeIcon.asClassName(Codicon.history),
							action: 'select-recent',
							targetPath: recPath,
						});
					}
				}
			}

			if (allowSwitchHost) {
				items.push({ type: 'separator', label: localize('adeCloudHostNavSep', "Host") });
				items.push({
					label: localize('adeCloudSwitchHostItem', "Switch Host..."),
					description: localize('adeCloudSwitchHostItemDesc', "Go back to select Local or another Cloud Host"),
					iconClass: ThemeIcon.asClassName(Codicon.arrowLeft),
					action: 'switch-host',
				});
			}

			const breadcrumb = hostOs === 'windows' && parsed.isWindowsDriveRoot
				? `${host.alias}:/`
				: `${host.alias}:${sepDirLabel}`;
			qp.prompt = browseError
				? localize('adeCloudLivePathErrorPrompt', "{0} — cannot list ({1}) · ↑ or Backspace for parent", breadcrumb, browseError.slice(0, 56))
				: localize('adeCloudLivePathHintPrompt', "{0} · ↑ / .. / Backspace: parent · Enter: open folder · 'Open': add", breadcrumb);
			qp.items = items;
		};

		const ensureDirLoadedAndRender = async (rawInput: string, forceNetwork = false, allowInitialFallback = false, visitedFallbackDirs?: Set<string>) => {
			if (settled) {
				return;
			}
			const parsed = parseLiveRemotePathInput(rawInput, hostOs, discoveredHome);
			if (!forceNetwork && dirCache.has(parsed.browseDir)) {
				qp.busy = false;
				renderItemsForState(qp.value);
				warmParentCache(parsed.parentDir);
				return;
			}

			const seq = ++requestSeq;
			qp.busy = true;
			renderItemsForState(rawInput);

			try {
				const entries = await backend.remoteReadDir(host.alias, parsed.browseDir);
				if (settled) {
					return;
				}
				dirCache.set(parsed.browseDir, entries);
				dirErrors.delete(parsed.browseDir);
				if (seq === requestSeq) {
					qp.busy = false;
					renderItemsForState(qp.value);
					warmParentCache(parsed.parentDir);
				}
			} catch (err) {
				if (settled) {
					return;
				}
				const rawErr = err instanceof Error ? err.message : String(err);
				const cleanErr = rawErr.replace(/^\[[A-Z]+\]\s*/, '');

				// On initial open before user edits, auto-discover real remote home / OS or walk up ONLY when the folder itself is missing ([ENOENT]/[ENOTDIR]) — never wipe the path down to '/' on SSH transport errors!
				const isMissingPathError = /\[(ENOENT|ENOTDIR)\]/i.test(rawErr) || /no such file or directory|not a directory/i.test(rawErr);
				if (allowInitialFallback && !userHasEditedValue && isMissingPathError) {
					const visited = visitedFallbackDirs ?? new Set<string>();
					visited.add(parsed.browseDir);
					if (!hadExplicitInitialDir && !visited.has('__probed_home__')) {
						visited.add('__probed_home__');
						try {
							const check = await backend.testConnection(host.id);
							if (!settled && !userHasEditedValue && check.ok) {
								if (check.os) {
									hostOs = check.os;
								}
								if (check.remoteHome) {
									discoveredHome = check.remoteHome;
									const realHome = normalizeRemoteProjectPath(check.remoteHome, hostOs);
									if (realHome !== parsed.browseDir && !visited.has(realHome)) {
										const nextDisplay = formatLiveRemoteDirInput(realHome, hostOs, false);
										setInputValueProgrammatically(nextDisplay);
										await ensureDirLoadedAndRender(nextDisplay, true, true, visited);
										return;
									}
								}
							}
						} catch {
							// proceed to parent walk-up
						}
					}
					if (!settled && !userHasEditedValue && parsed.parentDir !== undefined && parsed.parentDir !== parsed.browseDir && !visited.has(parsed.parentDir)) {
						const parentDisplay = formatLiveRemoteDirInput(parsed.parentDir, hostOs, parsed.omitLeadingSlashOnWindows);
						setInputValueProgrammatically(parentDisplay);
						await ensureDirLoadedAndRender(parentDisplay, true, true, visited);
						return;
					}
				}

				dirErrors.set(parsed.browseDir, cleanErr);
				dirCache.delete(parsed.browseDir);
				if (seq === requestSeq) {
					qp.busy = false;
					renderItemsForState(qp.value);
					warmParentCache(parsed.parentDir);
				}
			}
		};

		const navigateToDirectory = (dirPath: string) => {
			const curParsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
			const formatted = formatLiveRemoteDirInput(dirPath, hostOs, curParsed.omitLeadingSlashOnWindows);
			qp.validationMessage = undefined;
			clearDebounce();
			setInputValueProgrammatically(formatted);
			void ensureDirLoadedAndRender(formatted, false, false);
		};

		qp.title = allowSwitchHost
			? localize('adeBrowseCloudHostStep2Title', "Add Project (2/2) — Select Folder on {0}", host.name)
			: localize('adeBrowseCloudHostTitle', "Select Remote Project Folder on {0}", host.name);
		qp.placeholder = hostOs === 'windows'
			? localize('adeCloudLiveWinPathPlaceholder', "Type remote path (e.g. /C:/Users/...) or select a folder below")
			: localize('adeCloudLivePosixPathPlaceholder', "Type remote path (e.g. /home/...) or select a folder below");
		qp.matchOnLabel = false;
		qp.matchOnDescription = false;
		qp.matchOnDetail = false;
		qp.sortByLabel = false;
		qp.keepScrollPosition = false;
		qp.ignoreFocusOut = true;
		qp.customButton = true;
		qp.customLabel = localize('adeCloudConfirmAddProjectBtn', "Open");
		qp.customHover = localize('adeCloudConfirmAddProjectHover', "Add the folder path in the input box as a Project Workspace");
		updateHeaderButtons();

		const initialDisplay = formatLiveRemoteDirInput(initialDir, hostOs, false);
		setInputValueProgrammatically(initialDisplay);

		store.add(qp.onDidChangeValue(val => {
			if (suppressValueChange || settled) {
				return;
			}
			userHasEditedValue = true;
			qp.validationMessage = undefined;
			clearDebounce();

			const parsed = parseLiveRemotePathInput(val, hostOs, discoveredHome);
			if (dirCache.has(parsed.browseDir)) {
				// Instant 0ms popup when typing/filtering or pressing Backspace into a cached parent directory!
				requestSeq++;
				qp.busy = false;
				renderItemsForState(val);
				warmParentCache(parsed.parentDir);
				return;
			}

			renderItemsForState(val);
			debounceTimer = setTimeout(() => {
				debounceTimer = undefined;
				void ensureDirLoadedAndRender(qp.value, false, false);
			}, 60);
		}));

		store.add(qp.onDidTriggerButton(btn => {
			if (settled) {
				return;
			}
			if (btn === quickInput.backButton) {
				const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
				if (parsed.parentDir !== undefined) {
					navigateToDirectory(parsed.parentDir);
				} else if (allowSwitchHost) {
					finish('switch-host');
				}
				return;
			}
			if (btn === currentParentHeaderBtn) {
				const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
				if (parsed.parentDir !== undefined) {
					navigateToDirectory(parsed.parentDir);
				}
				return;
			}
			if (btn === currentHomeHeaderBtn) {
				const homeDir = resolveNormalizedHomeDir();
				if (homeDir) {
					navigateToDirectory(homeDir);
				}
				return;
			}
			if (btn === switchHostHeaderBtn) {
				finish('switch-host');
				return;
			}
			if (btn === newFolderHeaderBtn) {
				const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
				if (parsed.isWindowsDriveRoot) {
					qp.validationMessage = localize('adeCloudPickWinDriveBeforeMkdir', "Open a drive (e.g. /C:/) first before creating a new folder.");
					return;
				}
				const base = formatLiveRemoteDirInput(parsed.browseDir, hostOs, parsed.omitLeadingSlashOnWindows);
				const draftLeaf = 'new-folder';
				const nextVal = `${base}${draftLeaf}`;
				qp.validationMessage = undefined;
				userHasEditedValue = true;
				setInputValueProgrammatically(nextVal, [base.length, nextVal.length]);
				renderItemsForState(nextVal);
				return;
			}
			if (btn === refreshHeaderBtn) {
				const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
				dirCache.delete(parsed.browseDir);
				dirErrors.delete(parsed.browseDir);
				void ensureDirLoadedAndRender(qp.value, true, false);
				return;
			}
			if (btn === currentToggleDotBtn) {
				showDotFolders = !showDotFolders;
				updateHeaderButtons();
				renderItemsForState(qp.value);
			}
		}));

		store.add(qp.onDidTriggerItemButton(ev => {
			if (settled) {
				return;
			}
			if (ev.button === addAsProjectInlineBtn && ev.item.targetPath) {
				void confirmAndFinishWithPath(ev.item.targetPath);
			}
		}));

		store.add(qp.onDidCustom(() => {
			if (settled) {
				return;
			}
			const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
			void confirmAndFinishWithPath(parsed.targetPath);
		}));

		store.add(qp.onDidAccept(async () => {
			if (settled) {
				return;
			}
			const sel = qp.selectedItems[0] ?? qp.activeItems[0];
			if (!sel) {
				const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
				await confirmAndFinishWithPath(parsed.targetPath);
				return;
			}

			if (sel.action === 'loading') {
				return;
			}

			if (sel.action === 'show-dot-folders') {
				showDotFolders = true;
				updateHeaderButtons();
				renderItemsForState(qp.value);
				return;
			}

			if (sel.action === 'switch-host') {
				finish('switch-host');
				return;
			}

			if (sel.action === 'enter-dir' || sel.action === 'parent') {
				if (sel.targetPath) {
					navigateToDirectory(sel.targetPath);
				}
				return;
			}

			if (sel.action === 'select-current' || sel.action === 'select-path' || sel.action === 'select-recent') {
				const parsed = parseLiveRemotePathInput(qp.value, hostOs, discoveredHome);
				await confirmAndFinishWithPath(sel.targetPath ?? parsed.targetPath);
				return;
			}

			if ((sel.action === 'mkdir-and-enter' || sel.action === 'mkdir-and-select') && sel.targetPath) {
				const targetToCreate = normalizeRemoteProjectPath(sel.targetPath, hostOs);
				qp.busy = true;
				try {
					await backend.remoteMkdir(host.alias, targetToCreate);
					if (settled) {
						return;
					}
					dirCache.delete(posix.dirname(targetToCreate));
					if (sel.action === 'mkdir-and-select') {
						await backend.recordRecentDirectory(host.id, targetToCreate);
						if (settled) {
							return;
						}
						finish(buildCloudProjectUri(host.alias, targetToCreate, hostOs));
					} else {
						navigateToDirectory(targetToCreate);
					}
				} catch (err) {
					if (settled) {
						return;
					}
					qp.busy = false;
					const msg = err instanceof Error ? err.message : String(err);
					qp.validationMessage = msg;
					notifications?.error(msg);
				}
			}
		}));

		store.add(qp.onDidHide(() => {
			if (!settled) {
				finish(undefined);
			}
		}));

		qp.show();
		// Re-apply end-of-input cursor placement right after show() so QuickInput doesn't select-all the initial path!
		qp.valueSelection = [initialDisplay.length, initialDisplay.length];

		if (!hadExplicitInitialDir) {
			// Probe remote home & OS first on hosts without an explicit saved folder so we jump directly into actual $HOME / %USERPROFILE%!
			qp.busy = true;
			renderItemsForState(initialDisplay);
			void backend.testConnection(host.id).then(
				check => {
					if (settled) {
						return;
					}
					if (!userHasEditedValue && check.ok) {
						if (check.os) {
							hostOs = check.os;
						}
						if (check.remoteHome) {
							discoveredHome = check.remoteHome;
							const realHome = normalizeRemoteProjectPath(check.remoteHome, hostOs);
							const homeDisplay = formatLiveRemoteDirInput(realHome, hostOs, false);
							setInputValueProgrammatically(homeDisplay);
							void ensureDirLoadedAndRender(homeDisplay, false, true);
							return;
						}
					}
					void ensureDirLoadedAndRender(qp.value, false, true);
				},
				() => {
					if (!settled) {
						void ensureDirLoadedAndRender(qp.value, false, true);
					}
				},
			);
		} else {
			void ensureDirLoadedAndRender(initialDisplay, false, true);
		}
	});
}

function getCloudHostPickerIcon(os: AdeCloudHostOs): ThemeIcon {
	switch (os) {
		case 'windows':
			return Codicon.vm;
		case 'macos':
			return Codicon.deviceDesktop;
		default:
			return Codicon.serverEnvironment;
	}
}

function formatCloudHostOsLabel(os: AdeCloudHostOs): string {
	switch (os) {
		case 'windows':
			return 'Windows';
		case 'macos':
			return 'macOS';
		default:
			return 'Linux';
	}
}

function formatCloudHostPickerMeta(host: IAdeCloudHost): { readonly description: string; readonly detail?: string } {
	const statusText = !host.lastTestStatus
		? localize('adeCloudHostPickerUntested', "Untested")
		: host.lastTestStatus.ok
			? localize('adeCloudHostPickerOnlineMs', "● {0}ms", host.lastTestStatus.latencyMs)
			: localize('adeCloudHostPickerOffline', "● Offline");
	const description = `${formatCloudHostTargetLabel(host)} · ${formatCloudHostOsLabel(host.os)} · ${statusText}`;
	const detailParts: string[] = [];
	if (host.recentDirectories[0]) {
		detailParts.push(`$(history) ${host.recentDirectories[0]}`);
	}
	if (host.proxyJump) {
		detailParts.push(`$(debug-disconnect) via ${host.proxyJump}`);
	}
	return {
		description,
		detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
	};
}

export async function pickCloudHostProjectFolder(
	accessor: ServicesAccessor,
	preselectedHostIdOrAlias?: string,
): Promise<URI | undefined> {
	const instantiationService = accessor.get(IInstantiationService);
	const quickInput = accessor.get(IQuickInputService);
	const commands = accessor.get(ICommandService);
	const notifications = tryGetOptional<INotificationService>(accessor, INotificationService);
	const backend = tryGetOptional<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);
	if (!backend) {
		return undefined;
	}

	if (preselectedHostIdOrAlias) {
		const targetHost = await backend.getHost(preselectedHostIdOrAlias);
		if (targetHost) {
			return instantiationService.invokeFunction(acc => browseRemoteFolderOnCloudHost(acc, targetHost));
		}
	}

	const moveUpBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.arrowUp),
		tooltip: localize('adeMoveCloudHostUpBtnTooltip', "Move Host Up"),
	};
	const moveDownBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.arrowDown),
		tooltip: localize('adeMoveCloudHostDownBtnTooltip', "Move Host Down"),
	};
	const editBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.edit),
		tooltip: localize('adeEditCloudHostBtnTooltip', "Edit Cloud Host"),
	};

	while (true) {
		const currentHosts = [...await backend.listHosts()];
		type HostPickItem = IQuickPickItem & {
			readonly kind: 'host' | 'add-host' | 'import-vscode' | 'open-manager';
			readonly host?: IAdeCloudHost;
		};

		const buildItems = (list: readonly IAdeCloudHost[]): (HostPickItem | IQuickPickSeparator)[] => {
			const built: (HostPickItem | IQuickPickSeparator)[] = [
				{
					label: localize('adeAddNewCloudHostItem', "Add New Cloud Host..."),
					description: localize('adeAddNewCloudHostItemDesc', "Save a new SSH Cloud Host (IP, User, Port, SSH Key, ProxyJump)"),
					iconClass: ThemeIcon.asClassName(Codicon.add),
					alwaysShow: true,
					kind: 'add-host',
				},
				{
					label: localize('adeOpenCloudHostManagerItem', "Manage Saved Cloud Hosts..."),
					description: localize('adeOpenCloudHostManagerItemDesc', "Open Cloud Host Studio to edit, test, delete, or open terminals"),
					iconClass: ThemeIcon.asClassName(Codicon.serverProcess),
					alwaysShow: true,
					kind: 'open-manager',
				},
				{
					label: localize('adeImportVsCodeHostsItem', "Sync / Import Cloud Hosts from VS Code & ~/.ssh/config"),
					description: localize('adeImportVsCodeHostsItemDesc', "Migrate SSH hosts, platforms & recent remote project folders from VS Code"),
					iconClass: ThemeIcon.asClassName(Codicon.sync),
					kind: 'import-vscode',
				},
			];

			if (list.length > 0) {
				built.push({
					type: 'separator',
					label: localize('adeSavedCloudHostsSep', "Saved & Migrated Cloud Hosts ({0})", list.length),
				});
				for (let idx = 0; idx < list.length; idx++) {
					const h = list[idx];
					const meta = formatCloudHostPickerMeta(h);
					const buttons: IQuickInputButton[] = [];
					if (list.length > 1) {
						if (idx > 0) {
							buttons.push(moveUpBtn);
						}
						if (idx < list.length - 1) {
							buttons.push(moveDownBtn);
						}
					}
					buttons.push(editBtn);
					built.push({
						label: h.name,
						description: meta.description,
						detail: meta.detail,
						iconClass: ThemeIcon.asClassName(getCloudHostPickerIcon(h.os)),
						buttons,
						kind: 'host',
						host: h,
					});
				}
			}
			return built;
		};

		const picked = await new Promise<{ item?: HostPickItem; editHost?: IAdeCloudHost }>(resolve => {
			const qpStore = new DisposableStore();
			const qp = qpStore.add(quickInput.createQuickPick<HostPickItem>({ useSeparators: true }));
			qp.title = localize('adePickCloudHostTitle', "Select Cloud Host");
			qp.placeholder = localize('adePickCloudHostPlaceholder', "Choose a Cloud Host to browse & add its project folder");
			qp.prompt = currentHosts.length > 1
				? localize('adePickCloudHostReorderPrompt', "Click ↑/↓ to reorder hosts · Enter to browse folders")
				: undefined;
			qp.matchOnDescription = true;
			qp.matchOnDetail = true;
			qp.sortByLabel = false;
			qp.items = buildItems(currentHosts);
			let settled = false;
			qpStore.add(qp.onDidTriggerItemButton(ev => {
				if (!ev.item.host) {
					return;
				}
				if (ev.button === moveUpBtn || ev.button === moveDownBtn) {
					const idx = currentHosts.findIndex(h => h.id === ev.item.host!.id);
					const targetIdx = ev.button === moveUpBtn ? idx - 1 : idx + 1;
					if (idx >= 0 && targetIdx >= 0 && targetIdx < currentHosts.length) {
						const [moved] = currentHosts.splice(idx, 1);
						currentHosts.splice(targetIdx, 0, moved);
						const nextItems = buildItems(currentHosts);
						qp.items = nextItems;
						const activeItem = nextItems.find((entry): entry is HostPickItem => entry.type !== 'separator' && entry.host?.id === moved.id);
						if (activeItem) {
							qp.activeItems = [activeItem];
						}
						void backend.reorderHosts?.(currentHosts.map(h => h.id)).catch(() => { /* ignore reorder persist error */ });
					}
					return;
				}
				settled = true;
				qp.hide();
				resolve({ editHost: ev.item.host });
			}));
			qpStore.add(qp.onDidAccept(() => {
				settled = true;
				const sel = qp.selectedItems[0];
				qp.hide();
				resolve({ item: sel });
			}));
			qpStore.add(qp.onDidHide(() => {
				qpStore.dispose();
				if (!settled) {
					resolve({});
				}
			}));
			qp.show();
		});

		if (picked.editHost) {
			const toEdit = picked.editHost;
			await instantiationService.invokeFunction(acc => promptQuickUpsertCloudHost(acc, toEdit));
			continue;
		}

		if (!picked.item) {
			return undefined;
		}

		if (picked.item.kind === 'add-host') {
			const created = await instantiationService.invokeFunction(acc => promptQuickUpsertCloudHost(acc));
			if (created) {
				return instantiationService.invokeFunction(acc => browseRemoteFolderOnCloudHost(acc, created));
			}
			continue;
		}

		if (picked.item.kind === 'open-manager') {
			await commands.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID);
			return undefined;
		}

		if (picked.item.kind === 'import-vscode') {
			const res = await backend.importFromVsCodeAndSshConfig();
			notifications?.info(localize(
				'adeImportedVsCodeCloudHostsToast',
				"Synced {0} Cloud Host(s) ({1} new, {2} recent folders) from VS Code & SSH config.",
				res.totalHosts,
				res.importedCount,
				res.importedRecentFolders,
			));
			continue;
		}

		if (picked.item.kind === 'host' && picked.item.host) {
			const chosenHost = picked.item.host;
			const res = await instantiationService.invokeFunction(acc => browseRemoteFolderOnCloudHostWithBack(acc, chosenHost, true));
			if (res === 'switch-host') {
				continue;
			}
			return res;
		}
	}
}

export async function pickProjectFoldersWithCloudOption(
	accessor: ServicesAccessor,
	options: { readonly title?: string } = {},
): Promise<URI[] | undefined> {
	const instantiationService = accessor.get(IInstantiationService);
	const quickInput = accessor.get(IQuickInputService);
	const dialogs = accessor.get(IFileDialogService);
	const commands = accessor.get(ICommandService);
	const notifications = tryGetOptional<INotificationService>(accessor, INotificationService);
	const backend = tryGetOptional<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);

	const moveUpBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.arrowUp),
		tooltip: localize('adeMoveCloudHostUpBtnTooltip', "Move Host Up"),
	};
	const moveDownBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.arrowDown),
		tooltip: localize('adeMoveCloudHostDownBtnTooltip', "Move Host Down"),
	};
	const editBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.edit),
		tooltip: localize('adeEditCloudHostBtnTooltip', "Edit Cloud Host"),
	};
	const studioBtn: IQuickInputButton = {
		iconClass: ThemeIcon.asClassName(Codicon.settingsGear),
		tooltip: localize('adeOpenHostInStudioBtnTooltip', "Open in Cloud Host Studio"),
	};

	type HostStepItem = IQuickPickItem & {
		readonly kind: 'local' | 'cloud-host' | 'add-host' | 'open-manager' | 'import-vscode';
		readonly host?: IAdeCloudHost;
	};

	while (true) {
		const currentHosts = [...(backend ? await backend.listHosts().catch(() => []) : [])];

		const buildItems = (list: readonly IAdeCloudHost[]): (HostStepItem | IQuickPickSeparator)[] => {
			const built: (HostStepItem | IQuickPickSeparator)[] = [
				{
					type: 'separator',
					label: localize('adeHostStepLocalSep', "Local Host"),
				},
				{
					label: localize('adeHostStepLocalItem', "Local (This Computer)"),
					description: localize('adeHostStepLocalItemDesc', "Select folder(s) on this computer as project workspace(s)"),
					iconClass: ThemeIcon.asClassName(Codicon.deviceDesktop),
					alwaysShow: true,
					kind: 'local',
				},
				{
					type: 'separator',
					label: list.length > 0
						? localize('adeHostStepCloudListSepCount', "Cloud Hosts (SSH) · {0}", list.length)
						: localize('adeHostStepCloudListSepEmpty', "Cloud Hosts (SSH)"),
				},
			];

			for (let idx = 0; idx < list.length; idx++) {
				const h = list[idx];
				const meta = formatCloudHostPickerMeta(h);
				const buttons: IQuickInputButton[] = [];
				if (list.length > 1) {
					if (idx > 0) {
						buttons.push(moveUpBtn);
					}
					if (idx < list.length - 1) {
						buttons.push(moveDownBtn);
					}
				}
				buttons.push(editBtn, studioBtn);
				built.push({
					label: h.name,
					description: meta.description,
					detail: meta.detail,
					iconClass: ThemeIcon.asClassName(getCloudHostPickerIcon(h.os)),
					buttons,
					kind: 'cloud-host',
					host: h,
				});
			}

			built.push(
				{
					type: 'separator',
					label: localize('adeHostStepManageSep', "Cloud Host Management"),
				},
				{
					label: localize('adeAddNewCloudHostItem', "Add New Cloud Host..."),
					description: localize('adeHostStepAddNewDesc', "Save a new SSH Cloud Host (IP, User, Port, SSH Key, ProxyJump), then pick a folder"),
					iconClass: ThemeIcon.asClassName(Codicon.add),
					alwaysShow: true,
					kind: 'add-host',
				},
				{
					label: localize('adeOpenCloudHostManagerItem', "Manage Saved Cloud Hosts..."),
					description: localize('adeHostStepManageDesc', "Open Cloud Host Studio to edit, modify, test, or delete Cloud Hosts"),
					iconClass: ThemeIcon.asClassName(Codicon.serverProcess),
					alwaysShow: true,
					kind: 'open-manager',
				},
				{
					label: localize('adeImportVsCodeHostsItem', "Sync / Import Cloud Hosts from VS Code & ~/.ssh/config"),
					description: localize('adeImportVsCodeHostsItemDesc', "Migrate SSH hosts, platforms & recent remote project folders from VS Code"),
					iconClass: ThemeIcon.asClassName(Codicon.sync),
					kind: 'import-vscode',
				},
			);
			return built;
		};

		const picked = await new Promise<{ item?: HostStepItem; editHost?: IAdeCloudHost; studioHost?: IAdeCloudHost }>(resolve => {
			const qpStore = new DisposableStore();
			const qp = qpStore.add(quickInput.createQuickPick<HostStepItem>({ useSeparators: true }));
			qp.title = options.title
				? localize('adeSelectHostWithPrefixTitle', "{0} (1/2) — Select Host", options.title)
				: localize('adeSelectHostStep1Title', "Add Project (1/2) — Select Host");
			qp.placeholder = localize('adeSelectHostStep1Placeholder', "Choose Local (This Computer) or select a Cloud Host to pick a folder on it");
			qp.prompt = currentHosts.length > 1
				? localize('adeSelectHostStep1ReorderPrompt', "Click ↑/↓ to reorder hosts · Enter to browse folders")
				: undefined;
			qp.matchOnDescription = true;
			qp.matchOnDetail = true;
			qp.sortByLabel = false;
			qp.items = buildItems(currentHosts);
			let settled = false;
			qpStore.add(qp.onDidTriggerItemButton(ev => {
				if (!ev.item.host) {
					return;
				}
				if (ev.button === moveUpBtn || ev.button === moveDownBtn) {
					const idx = currentHosts.findIndex(h => h.id === ev.item.host!.id);
					const targetIdx = ev.button === moveUpBtn ? idx - 1 : idx + 1;
					if (idx >= 0 && targetIdx >= 0 && targetIdx < currentHosts.length) {
						const [moved] = currentHosts.splice(idx, 1);
						currentHosts.splice(targetIdx, 0, moved);
						const nextItems = buildItems(currentHosts);
						qp.items = nextItems;
						const activeItem = nextItems.find((entry): entry is HostStepItem => entry.type !== 'separator' && entry.host?.id === moved.id);
						if (activeItem) {
							qp.activeItems = [activeItem];
						}
						void backend?.reorderHosts?.(currentHosts.map(h => h.id)).catch(() => { /* ignore reorder persist error */ });
					}
					return;
				}
				settled = true;
				qp.hide();
				if (ev.button === studioBtn) {
					resolve({ studioHost: ev.item.host });
				} else {
					resolve({ editHost: ev.item.host });
				}
			}));
			qpStore.add(qp.onDidAccept(() => {
				settled = true;
				const sel = qp.selectedItems[0];
				qp.hide();
				resolve({ item: sel });
			}));
			qpStore.add(qp.onDidHide(() => {
				qpStore.dispose();
				if (!settled) {
					resolve({});
				}
			}));
			qp.show();
		});

		if (picked.studioHost) {
			await commands.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID, picked.studioHost.alias);
			return undefined;
		}

		if (picked.editHost) {
			const toEdit = picked.editHost;
			await instantiationService.invokeFunction(acc => promptQuickUpsertCloudHost(acc, toEdit));
			continue;
		}

		if (!picked.item) {
			return undefined;
		}

		if (picked.item.kind === 'local') {
			return dialogs.showOpenDialog({
				title: options.title ?? localize('adeSelectLocalProjectFolderDialog', "Add Local Project Folder"),
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: true,
				availableFileSystems: [Schemas.file],
				defaultUri: await dialogs.defaultFolderPath(Schemas.file),
			});
		}

		if (picked.item.kind === 'cloud-host' && picked.item.host) {
			const chosenHost = picked.item.host;
			const cloudRes = await instantiationService.invokeFunction(acc => browseRemoteFolderOnCloudHostWithBack(acc, chosenHost, true));
			if (cloudRes === 'switch-host') {
				continue;
			}
			return cloudRes ? [cloudRes] : undefined;
		}

		if (picked.item.kind === 'add-host') {
			const created = await instantiationService.invokeFunction(acc => promptQuickUpsertCloudHost(acc));
			if (created) {
				const cloudRes = await instantiationService.invokeFunction(acc => browseRemoteFolderOnCloudHostWithBack(acc, created, true));
				if (cloudRes === 'switch-host') {
					continue;
				}
				return cloudRes ? [cloudRes] : undefined;
			}
			continue;
		}

		if (picked.item.kind === 'open-manager') {
			await commands.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID);
			return undefined;
		}

		if (picked.item.kind === 'import-vscode' && backend) {
			const res = await backend.importFromVsCodeAndSshConfig();
			notifications?.info(localize(
				'adeImportedVsCodeCloudHostsToast',
				"Synced {0} Cloud Host(s) ({1} new, {2} recent folders) from VS Code & SSH config.",
				res.totalHosts,
				res.importedCount,
				res.importedRecentFolders,
			));
			continue;
		}
		return undefined;
	}
}

CommandsRegistry.registerCommand('aexus.ade.getCloudHostSshContext', async (accessor: ServicesAccessor, rawAlias?: unknown) => {
	const cloudHosts = tryGetOptional<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);
	if (!cloudHosts) {
		return undefined;
	}
	const configService = tryGetOptional<IConfigurationService>(accessor, IConfigurationService);
	const configuredSshPath = configService?.getValue<string>('remote.SSH.path')?.trim() || undefined;
	const alias = typeof rawAlias === 'string' ? rawAlias.trim() : '';
	const [effectiveSshConfigPath, matched] = await Promise.all([
		cloudHosts.getEffectiveSshConfigPath().catch(() => undefined),
		alias ? cloudHosts.getHost(alias).catch(() => undefined) : Promise.resolve(undefined),
	]);
	return {
		effectiveSshConfigPath,
		alias: matched?.alias || alias || undefined,
		os: matched?.os ?? 'linux',
		strictHostKeyChecking: matched?.strictHostKeyChecking,
		remoteHome: matched?.lastTestStatus?.remoteHome,
		hostName: matched?.hostName,
		user: matched?.user,
		port: matched?.port,
		sshExecutable: configuredSshPath,
	};
});
