/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { watch as watchFs, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { listenForCli } from './adeCli';
import { secretaryPrompt, secretaryTemplateKey, visiblePrompt } from './secretaryPrompt';
import { registerSecretaryDocs } from './secretaryDocs';
import { readPlanQuota } from './planQuota';
import { isLocalCliSession } from './acp';
import { AcpLiveSessions, antigravityTurn, readAntigravityAnnotationTitle } from './acpLiveSessions';
import { OtherLiveSessions } from './otherLiveSessions';
import { type LiveSession, type SessionProgress } from './sessionActivity';
import { createCodexImagePreparer } from './codexImages';
import { CodexLiveSessions, readCodexSessionIndex } from './codexLiveSessions';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
	buildOptionGroupsForSession,
	clampThinkingLevelForModel,
	discoverCustomizationFiles,
	discoverEngineModelCatalog,
	discoverEngineModels,
	type EngineId,
	discoverSlashCommands,
	readSkillOrCommandTemplate,
	registerRemoteCapabilitiesReader,
	resolveSupportedThinkingLevelsForModel,
	SessionConfigState,
} from './capabilities';
import {
	buildRemotePersistentPrefix,
	clearCloudTransportCaches,
	CloudHostSshContext,
	CloudHostTarget,
	evictRemoteTranscriptForSession,
	isCloudUri,
	isLegacyCloudBridgeCwd,
	normalizeCloudAuthority,
	normalizeCloudProjectUriString,
	normalizeRemoteCwdForCompare,
	notifySystemResume,
	parseCloudProjectUri,
	probeRemoteEngines,
	readRemoteTextFilesBatch,
	registerCloudTransportBridge,
	resolveCloudHostTarget,
	resolveRemoteRealpath,
	terminateRemotePersistentSessionsByPrefix,
	toRemoteNativePath,
} from './cloudTransport';
import {
	buildMissingEngineMarkdown,
	buildMissingRemoteEngineMarkdown,
	definitions,
	belongsToProject,
	ENGINE_ALIASES,
	EngineDefinition,
	extractAttachmentsAndRefs,
	findSessionById,
	formatMissingEngineMessage,
	formatMissingRemoteEngineMessage,
	formatRecordProjectLabel,
	isEqualOrParent,
	isProjectSession,
	isSupersededStaleTitle,
	parseOptionalUri,
	parseSlashRequest,
	recordCloudAuthority,
	RecordEntry,
	recordProjectUri,
	recordSupersededLabel,
	remoteNativePathToCloudUri,
	restoreHistoryAttachments,
	resolveCompletedTurnUsage,
	resolveDefaultModeForEngine,
	resolveDefaultPermissionsForEngine,
	resolveDefaultSandboxForEngine,
	toEngineType,
	toSendOptions,
	toSessionOptionsRecord,
	toVsCodeOptionGroups,
	withSessionDefaults,
} from './extensionSessionHelpers';
import { createSlashCommandHandlers } from './extensionSlashCommands';
import {
	projectTopSessionsByEngine,
	scanRemoteHostSessionsFast,
	withCleanTimeout,
} from './fastSessionScan';
import {
	createThinkingSegmentTracker,
	EngineRuntime,
	EngineRuntimeCapabilities,
	findExecutable,
	getConfiguredEngineIdleStallTimeoutMs,
	getConfiguredEngineTurnTimeoutMs,
	HistoryEntry,
	type OpenHistory,
	isAutonomousModeEnabled,
	NativeSession,
	normalizeHistoryThinkingBlocks,
	shouldPreserveSessionId,
	type ThinkingProgressDelta,
} from './runtime';
import { evictClaudeRemoteHistoryCache } from './claude';
import { IdleSlotReaper } from './lruCache';
import { SessionTurnCoordinator } from './turnCoordinator';
import { type EngineTurnTokenUsage } from './usageTracker';

let flushPendingExtensionSaves: (() => Promise<void>) | undefined;

// Match the workbench's display limit without retaining a slice of a multi-MB prompt.
const MAX_SESSION_TITLE_LENGTH = 240;
function compactAutoTitle(title: string): string {
	const collapsed = title.replace(/\s+/g, ' ').trim();
	if (collapsed.length <= MAX_SESSION_TITLE_LENGTH) { return collapsed; }
	const prefix = collapsed.slice(0, MAX_SESSION_TITLE_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
	return Buffer.from(prefix).toString() + '…';
}

function sessionIndexRecord(record: RecordEntry): RecordEntry {
	if (record.engine !== 'codex' || record.cloudProjectUri || record.secretary || record.archivedSecretary
		|| record.provisional || record.unmaterialized || record.customLabel || record.pendingTitle || record.supersededLabels?.length) {
		return record;
	}
	const longLabel = record.label?.length > MAX_SESSION_TITLE_LENGTH;
	const initialTitle = record.initialTitle;
	const longInitial = initialTitle && initialTitle.length > MAX_SESSION_TITLE_LENGTH;
	if ((!longLabel && !longInitial) || isLegacyCloudBridgeCwd(record.cwd)) { return record; }
	const result = { ...record };
	if (longLabel) { result.label = compactAutoTitle(record.label); }
	if (longInitial) { result.initialTitle = initialTitle === record.label ? result.label : compactAutoTitle(initialTitle); }
	return result;
}

export async function deactivate(): Promise<void> {
	await flushPendingExtensionSaves?.();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	registerSecretaryDocs(context);
	registerCloudTransportBridge({
		getCloudHostSshContext: async authority => Promise.resolve(
			vscode.commands.executeCommand<CloudHostSshContext | undefined>('aexus.ade.getCloudHostSshContext', authority),
		).catch(() => undefined),
		getConfiguredSshExecutable: () => vscode.workspace.getConfiguration('remote.SSH', null).get<string>('path')?.trim() || undefined,
		getConfiguredRemoteCliPaths: () => vscode.workspace.getConfiguration('aexus.ade', null).get<Record<string, Record<string, string>>>('remoteCliPaths', {}),
		createCancellationError: () => new vscode.CancellationError(),
	});
	const FAST_INITIAL_REMOTE_TARGET = Symbol('fastInitialRemoteTarget');
	type MaybeFastRemoteTarget = CloudHostTarget & { readonly [FAST_INITIAL_REMOTE_TARGET]?: boolean };
	const REMOTE_CAPS_CONFIG_WARM_TTL_MS = 15_000;
	const CLOUD_RUNTIME_IDLE_TTL_MS = 5 * 60_000;
	const MAX_BOUNDED_CACHE_ENTRIES = 256;
	const MAX_LAST_TURN_REPLIES = 32;
	const MAX_LAST_TURN_REPLY_CHARS = 65_536;
	const setBoundedMap = <K, V>(map: Map<K, V>, k: K, v: V, max = MAX_BOUNDED_CACHE_ENTRIES): void => {
		if (map.has(k)) {
			map.delete(k);
		}
		map.set(k, v);
		while (map.size > max) {
			const oldest = map.keys().next().value;
			if (oldest === undefined) { break; }
			map.delete(oldest);
		}
	};
	const warmedRemoteCapsConfigExpiresAt = new Map<string, number>();
	const inflightRemoteOptionsWarmups = new Map<string, Promise<void>>();
	const remoteOptionsLastProbedAt = new Map<string, number>();
	registerRemoteCapabilitiesReader(async (target, remotePaths) => {
		const normAuth = normalizeCloudAuthority(target.authority);
		const warmKey = `${normAuth}|${remotePaths.join('\0')}`;
		if ((target as MaybeFastRemoteTarget)[FAST_INITIAL_REMOTE_TARGET]) {
			if ((warmedRemoteCapsConfigExpiresAt.get(warmKey) ?? 0) <= Date.now()) {
				return new Map<string, string | undefined>();
			}
		}
		const res = await readRemoteTextFilesBatch(target, remotePaths);
		setBoundedMap(warmedRemoteCapsConfigExpiresAt, warmKey, Date.now() + REMOTE_CAPS_CONFIG_WARM_TTL_MS);
		return res;
	});

	const sessionsStorageDir = context.globalStorageUri?.fsPath?.trim() || undefined;
	const sessionsStorageFile = sessionsStorageDir ? path.join(sessionsStorageDir, 'native-sessions-v1.json') : undefined;
	let storageTmpSeq = 0;
	const writeSessionsFileAtomic = async (filePath: string, snapshotJson: string): Promise<void> => {
		const dir = path.dirname(filePath);
		await fs.mkdir(dir, { recursive: true });
		const tmpPath = `${filePath}.tmp.${process.pid}.${++storageTmpSeq}`;
		try {
			await fs.writeFile(tmpPath, snapshotJson, { encoding: 'utf8', mode: 0o600 });
			await fs.rename(tmpPath, filePath);
		} catch (error) {
			await fs.unlink(tmpPath).catch(() => undefined);
			throw error;
		}
	};
	const clearLegacyNativeSessionsGlobalState = async (): Promise<boolean> => {
		try {
			await context.globalState.update('nativeSessions', undefined);
			return true;
		} catch {
			return false;
		}
	};

	let rawStoredRecords: Record<string, RecordEntry> = {};
	let loadedFromFile = false;
	let needsIndexMigration = false;
	const legacyStored = context.globalState.get<Record<string, RecordEntry> | undefined>('nativeSessions');
	let hasLegacyGlobalState = legacyStored !== undefined;
	if (sessionsStorageFile) {
		try {
			const rawText = await fs.readFile(sessionsStorageFile, 'utf8');
			const parsed = JSON.parse(rawText) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				rawStoredRecords = parsed as Record<string, RecordEntry>;
				loadedFromFile = true;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				console.warn('[aexus-agents] failed to read native-sessions-v1.json:', error);
			}
		}
	}
	if (!loadedFromFile) {
		if (legacyStored && typeof legacyStored === 'object' && !Array.isArray(legacyStored)) {
			rawStoredRecords = legacyStored;
			if (sessionsStorageFile && Object.keys(legacyStored).length > 0) {
				needsIndexMigration = true;
			}
		}
	} else if (hasLegacyGlobalState) {
		hasLegacyGlobalState = false;
		void clearLegacyNativeSessionsGlobalState();
	}
	const records = new Map<string, RecordEntry>();
	const secretaryCwd = context.globalStorageUri && path.join(context.globalStorageUri.fsPath, 'secretary');
	// Untagged records belong to Code, including history from before Nexus.
	const secretaryRecords = (view?: RecordEntry['secretaryView'] | null) =>
		[...records.values()].filter(record => record.secretary && record.secretaryView === (view ?? undefined));
	const restoreSecretary = (record: RecordEntry) => {
		// Only this profile's own native conversations belong in its secretary history.
		if (!record.secretary && !record.attachedSidebar && !record.attachedProjectUri && !record.parentId && !record.cloudProjectUri && record.cwd === secretaryCwd) {
			record.secretary = true;
			record.archivedSecretary = true;
		}
	};
	for (const [storedKey, record] of Object.entries(rawStoredRecords)) {
		if (!record || typeof record !== 'object') {
			continue;
		}
		record.resourceId ??= record.id;
		restoreSecretary(record);
		delete record.preparingOrSending;
		if ((record.engine === 'codex' || record.engine === 'cline') && record.provisional === undefined && record.initialTitle && record.label === record.initialTitle) {
			record.provisional = true;
		}
		const indexed = sessionIndexRecord(record);
		needsIndexMigration ||= indexed !== record;
		records.set(storedKey, indexed);
	}

	const runtimes = new Map<string, EngineRuntime>();
	const runtimeSessionSubs = new Map<string, vscode.Disposable>();
	const cloudRuntimes = new Map<string, { runtime: EngineRuntime; sub?: vscode.Disposable; command: string; os: CloudHostTarget['os']; alias: string; authority: string }>();
	const cloudRuntimeReaper = new IdleSlotReaper<string>();
	const runtimeCapsCache = new Map<string, EngineRuntimeCapabilities>();
	const runtimeCapsPending = new Map<string, Promise<{ caps: EngineRuntimeCapabilities; changed: boolean }>>();
	const runtimeCapsRefreshedAt = new Map<string, number>();
	const runtimeCapsGeneration = new Map<string, number>();
	const lastActiveCwdByType = new Map<string, string>();
	const cloneThinkingLevelsByModel = (
		map: Readonly<Record<string, readonly string[]>> | undefined,
	): Record<string, string[]> | undefined => {
		if (!map || typeof map !== 'object' || Array.isArray(map)) {
			return undefined;
		}
		const out: Record<string, string[]> = {};
		let count = 0;
		for (const [modelId, levels] of Object.entries(map)) {
			if (!modelId.trim() || !Array.isArray(levels)) {
				continue;
			}
			out[modelId] = levels.filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0);
			count++;
		}
		return count > 0 ? out : undefined;
	};
	const PERSISTED_CAPS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
	const persistedCapsRaw = context.globalState.get<unknown>('runtimeCapsCache');
	if (persistedCapsRaw && typeof persistedCapsRaw === 'object' && !Array.isArray(persistedCapsRaw)) {
		const nowMs = Date.now();
		for (const [savedKey, savedCaps] of Object.entries(persistedCapsRaw as Record<string, EngineRuntimeCapabilities & { updatedAt?: number }>)) {
			if (!savedCaps || typeof savedCaps !== 'object') {
				continue;
			}
			if (typeof savedCaps.updatedAt === 'number' && nowMs - savedCaps.updatedAt > PERSISTED_CAPS_MAX_AGE_MS) {
				continue;
			}
			const wildcardKey = savedKey.endsWith(':*') ? savedKey : `${savedKey}:*`;
			const thinkingLevelsByModel = cloneThinkingLevelsByModel(savedCaps.thinkingLevelsByModel);
			runtimeCapsCache.set(wildcardKey, {
				defaultThinking: savedCaps.defaultThinking,
				defaultModel: typeof savedCaps.defaultModel === 'string' && savedCaps.defaultModel.trim() ? savedCaps.defaultModel.trim() : undefined,
				models: Array.isArray(savedCaps.models) ? savedCaps.models.map(m => ({ ...m })) : undefined,
				modes: Array.isArray(savedCaps.modes) ? savedCaps.modes.map(m => ({ ...m })) : undefined,
				...(thinkingLevelsByModel ? { thinkingLevelsByModel } : {}),
			});
		}
	}
	context.subscriptions.push({
		dispose: () => {
			for (const sub of runtimeSessionSubs.values()) {
				sub.dispose();
			}
			runtimeSessionSubs.clear();
			for (const rt of runtimes.values()) {
				rt.dispose();
			}
			runtimes.clear();
			cloudRuntimeReaper.clear();
			for (const entry of cloudRuntimes.values()) {
				entry.sub?.dispose();
				entry.runtime.dispose();
			}
			cloudRuntimes.clear();
		},
	});
	const disposeCloudRuntimesForAuthority = (authority?: string) => {
		const norm = authority ? normalizeCloudAuthority(authority) : undefined;
		for (const [poolKey, entry] of [...cloudRuntimes.entries()]) {
			if (!norm || entry.authority === norm) {
				cloudRuntimeReaper.cancel(poolKey);
				entry.sub?.dispose();
				entry.runtime.dispose();
				cloudRuntimes.delete(poolKey);
			}
		}
	};
	const clearCloudCapsCache = (authority?: string) => {
		const prefix = authority ? `cloud:${normalizeCloudAuthority(authority)}:` : 'cloud:';
		for (const k of [...runtimeCapsCache.keys()]) {
			if (k.startsWith(prefix)) {
				runtimeCapsCache.delete(k);
			}
		}
		for (const k of [...runtimeCapsRefreshedAt.keys()]) {
			if (k.startsWith(prefix)) {
				runtimeCapsRefreshedAt.delete(k);
			}
		}
	};

	const controllers = new Map<string, vscode.ChatSessionItemController>();
	const optionChangeEmitters = new Map<string, vscode.EventEmitter<vscode.ChatSessionOptionChangeEvent>>();
	const providerOptionsChangeEmitters = new Map<string, vscode.EventEmitter<void>>();
	const inputStatesByType = new Map<string, Set<vscode.ChatSessionInputState>>();
	const customizationChangedEmitter = new vscode.EventEmitter<void>();
	context.subscriptions.push(customizationChangedEmitter);

	const turnCoordinator = new SessionTurnCoordinator<vscode.CancellationTokenSource>();
	type Steer = (text: string, refs: readonly vscode.ChatPromptReference[]) => Promise<void>;
	const activeSteers = new WeakMap<RecordEntry, Promise<Steer | undefined>>();
	const lastTurnReplies = new Map<string, string>();
	const lastTurnErrors = new Map<string, string>();
	const opened = new Map<string, {
		changed: vscode.EventEmitter<vscode.ChatSession['history']>;
		cancellation: vscode.CancellationTokenSource;
		record: RecordEntry;
		transcript: OpenHistory;
		external?: boolean;
		reading?: Promise<void>;
	}>();
	const available: Array<EngineDefinition & { command: string | undefined }> = await Promise.all(
		definitions.map(async definition => ({ ...definition, command: await findExecutable(definition.executable) })),
	);

	const ensureEngineCommand = async (shortEngine: string): Promise<string | undefined> => {
		const entry = available.find(candidate => candidate.id === shortEngine);
		if (!entry) {
			return undefined;
		}
		if (entry.command) {
			return entry.command;
		}
		const discovered = await findExecutable(entry.executable);
		if (discovered) {
			entry.command = discovered;
		}
		return entry.command;
	};

	const refreshAvailableEngines = async (): Promise<void> => {
		await Promise.all(available.map(async entry => {
			const nextCmd = await findExecutable(entry.executable);
			if (entry.command !== nextCmd) {
				entry.command = nextCmd;
				const prevRuntime = runtimes.get(entry.id);
				if (prevRuntime) {
					runtimeSessionSubs.get(entry.id)?.dispose();
					runtimeSessionSubs.delete(entry.id);
					prevRuntime.dispose();
					runtimes.delete(entry.id);
				}
			}
		}));
	};


	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('aexus.ade.cliPaths') || event.affectsConfiguration('aexus.agentEngines')) {
			void refreshAvailableEngines();
		}
		if (event.affectsConfiguration('aexus.ade.remoteCliPaths') || event.affectsConfiguration('remote.SSH.path')) {
			clearCloudTransportCaches();
			disposeCloudRuntimesForAuthority();
			clearCloudCapsCache();
		}
		if (event.affectsConfiguration('aexus.ade.autonomousMode')) {
			for (const emitter of providerOptionsChangeEmitters.values()) {
				emitter.fire();
			}
		}
	}));

	const promptConfigureCliPaths = (message: string) => {
		const configureLabel = vscode.l10n.t('Configure CLI Paths…');
		void vscode.window.showWarningMessage(message, configureLabel).then(choice => {
			if (choice === configureLabel) {
				void vscode.commands.executeCommand('workbench.action.openSettings', 'aexus.ade.cliPaths');
			}
		});
	};

	const promptConfigureCloudHost = (message: string, hostAlias: string, isSshError: boolean) => {
		const actionLabel = isSshError
			? vscode.l10n.t('Manage Cloud Hosts…')
			: vscode.l10n.t('Configure Remote CLI Paths…');
		void vscode.window.showWarningMessage(message, actionLabel).then(choice => {
			if (choice === actionLabel) {
				if (isSshError) {
					void vscode.commands.executeCommand('workbench.action.aexusCloudHosts.manage', hostAlias);
				} else {
					void vscode.commands.executeCommand('workbench.action.openSettings', 'aexus.ade.remoteCliPaths');
				}
			}
		});
	};


	const key = (engine: string, id: string) => `${engine}:${id}`;
	const identity = (record: RecordEntry) => key(record.engine, record.resourceId ?? record.id);
	const deleting = new Set<RecordEntry>();
	const isRecordBusy = (record: RecordEntry) => turnCoordinator.isBusy(identity(record));
	const isRecordTurnActive = (record: RecordEntry): boolean => Boolean(
		record.preparingOrSending
		|| turnCoordinator.isBusy(identity(record))
	);
	const syncRecordStorageKey = (record: RecordEntry, prevId: string) => {
		if (record.id === prevId) {
			return;
		}
		let oldMapKey: string | undefined;
		for (const [k, v] of records.entries()) {
			if (v === record) {
				oldMapKey = k;
				break;
			}
		}
		const nextPlainKey = key(record.engine, record.id);
		const cloudAuth = recordCloudAuthority(record);
		const nextMapKey = record.resourceId && record.resourceId.startsWith('ade-')
			? key(record.engine, record.resourceId)
			: (cloudAuth && ((records.has(nextPlainKey) && records.get(nextPlainKey) !== record) || oldMapKey?.startsWith('cloud:'))
				? `cloud:${cloudAuth}:${nextPlainKey}`
				: nextPlainKey);
		if (oldMapKey && oldMapKey !== nextMapKey) {
			records.delete(oldMapKey);
		} else if (nextMapKey !== key(record.engine, prevId)) {
			records.delete(key(record.engine, prevId));
		}
		records.set(nextMapKey, record);
	};
	const resource = (record: RecordEntry) => vscode.Uri.from({ scheme: `aexus-${record.engine}`, path: `/${record.resourceId ?? record.id}` });
	const findParentRecord = (record: RecordEntry): RecordEntry | undefined => {
		if (!record.parentId) {
			return undefined;
		}
		const cloudAuth = recordCloudAuthority(record);
		const plainKey = key(record.engine, record.parentId);
		if (cloudAuth) {
			const cloudParent = records.get(`cloud:${cloudAuth}:${plainKey}`);
			if (cloudParent) {
				return cloudParent;
			}
		}
		const direct = records.get(plainKey);
		if (direct && direct.engine === record.engine && direct.id === record.parentId && recordCloudAuthority(direct) === cloudAuth) {
			return direct;
		}
		// Resolve a parent conversation saved under its resource ID.
		for (const candidate of records.values()) {
			if (
				candidate.engine === record.engine
				&& candidate.id === record.parentId
				&& recordCloudAuthority(candidate) === cloudAuth
			) {
				return candidate;
			}
		}
		return undefined;
	};
	const parentResource = (record: RecordEntry) => !record.attachedSidebar && record.parentId
		? resource(findParentRecord(record) ?? { ...record, id: record.parentId, resourceId: record.parentId })
		: undefined;
	const describe = (record: RecordEntry) => ({
		secretary: record.secretary,
		engineId: `aexus-${record.engine}`,
		resource: resource(record),
		...(!record.attachedSidebar && { parentResource: parentResource(record) }),
		projectUri: recordProjectUri(record),
		label: record.label,
		customLabel: record.customLabel,
		titlePending: !!record.pendingTitle,
		updated: record.updated,
		nativeId: record.id,
		provisional: Boolean(record.provisional),
	});

	const SAVE_DEBOUNCE_MS = 1000;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	let saveWaiters: Array<() => void> = [];
	let stateWriteRunning = false;
	let stateWriteDirty = false;
	let lastSavedStateHash: string | undefined;
	let inFlightStateWrite: Promise<void> = Promise.resolve();
	let capsSaveTimer: ReturnType<typeof setTimeout> | undefined;
	let inFlightCapsWrite: Promise<void> = Promise.resolve();

	const writeStateNow = async (): Promise<void> => {
		const serialized: Record<string, RecordEntry> = {};
		for (const [k, record] of records.entries()) {
			const rec = sessionIndexRecord(record);
			if (rec.preparingOrSending !== undefined) {
				const { preparingOrSending: _transient, ...rest } = rec;
				serialized[k] = rest;
			} else {
				serialized[k] = rec;
			}
		}
		const snapshotJson = JSON.stringify(serialized);
		const snapshotHash = createHash('sha256').update(snapshotJson).digest('hex');
		if (snapshotHash === lastSavedStateHash) {
			return;
		}
		if (sessionsStorageFile) {
			await writeSessionsFileAtomic(sessionsStorageFile, snapshotJson);
			if (hasLegacyGlobalState) {
				hasLegacyGlobalState = false;
				const cleared = await clearLegacyNativeSessionsGlobalState();
				if (!cleared) {
					hasLegacyGlobalState = true;
				}
			}
		} else {
			await context.globalState.update('nativeSessions', serialized);
		}
		lastSavedStateHash = snapshotHash;
	};

	const pumpStateWrite = (): Promise<void> => {
		stateWriteDirty = true;
		if (stateWriteRunning) {
			return inFlightStateWrite;
		}
		stateWriteRunning = true;
		const run = (async () => {
			try {
				while (stateWriteDirty) {
					stateWriteDirty = false;
					try {
						await writeStateNow();
					} catch {
						// Keep serialized state writer healthy across transient storage errors.
					}
				}
			} finally {
				stateWriteRunning = false;
			}
		})();
		inFlightStateWrite = run;
		return run;
	};

	const triggerImmediateSave = (): Promise<void> => {
		if (saveTimer !== undefined) {
			clearTimeout(saveTimer);
			saveTimer = undefined;
		}
		const waiters = saveWaiters;
		saveWaiters = [];
		const writePromise = pumpStateWrite();
		if (waiters.length > 0) {
			void writePromise.finally(() => {
				for (const w of waiters) {
					w();
				}
			});
		}
		return writePromise;
	};

	const save = (): Promise<void> => new Promise<void>(resolve => {
		saveWaiters.push(resolve);
		if (saveTimer !== undefined) {
			return;
		}
		saveTimer = setTimeout(() => {
			saveTimer = undefined;
			const waiters = saveWaiters;
			saveWaiters = [];
			void pumpStateWrite().finally(() => {
				for (const w of waiters) {
					w();
				}
			});
		}, SAVE_DEBOUNCE_MS);
	});

	const writeRuntimeCapsNow = async (): Promise<void> => {
		const toSave: Record<string, EngineRuntimeCapabilities & { updatedAt: number }> = {};
		const nowMs = Date.now();
		for (const [cacheKey, val] of runtimeCapsCache.entries()) {
			if (!cacheKey.endsWith(':*')) {
				continue;
			}
			const persistedKey = cacheKey.startsWith('cloud:') ? cacheKey : cacheKey.slice(0, -2);
			if ((val.models && val.models.length > 0) || val.defaultModel || (val.modes && val.modes.length > 0) || val.thinkingLevelsByModel) {
				const thinkingLevelsByModel = cloneThinkingLevelsByModel(val.thinkingLevelsByModel);
				toSave[persistedKey] = {
					defaultModel: val.defaultModel,
					defaultThinking: val.defaultThinking,
					models: val.models?.map(m => ({ ...m })),
					modes: val.modes?.map(m => ({ ...m })),
					...(thinkingLevelsByModel ? { thinkingLevelsByModel } : {}),
					updatedAt: nowMs,
				};
			}
		}
		await context.globalState.update('runtimeCapsCache', toSave);
	};

	const enqueueCapsWrite = (): Promise<void> => {
		const next = inFlightCapsWrite.then(() => writeRuntimeCapsNow(), () => writeRuntimeCapsNow());
		inFlightCapsWrite = next.catch(() => undefined);
		return next;
	};

	const persistRuntimeCaps = (): void => {
		if (capsSaveTimer !== undefined) {
			return;
		}
		capsSaveTimer = setTimeout(() => {
			capsSaveTimer = undefined;
			void enqueueCapsWrite();
		}, 150);
	};

	const flushAllPendingSaves = async (): Promise<void> => {
		if (saveTimer !== undefined || stateWriteDirty) {
			void triggerImmediateSave().catch(() => undefined);
		}
		if (capsSaveTimer !== undefined) {
			clearTimeout(capsSaveTimer);
			capsSaveTimer = undefined;
			void enqueueCapsWrite();
		}
		await Promise.allSettled([inFlightStateWrite, inFlightCapsWrite]);
	};
	if (needsIndexMigration) {
		await pumpStateWrite();
	}
	flushPendingExtensionSaves = flushAllPendingSaves;
	context.subscriptions.push({
		dispose: () => {
			void flushAllPendingSaves();
		},
	});

	const getSessionConfig = (record: RecordEntry): SessionConfigState => {
		const saved = record.sessionConfig ?? {};
		// A native transcript belongs to just this conversation. Keep it out
		// of the engine-wide capability cache and respect an explicit reset.
		if (!record.lastModel && !record.lastThinking) { return saved; }
		const model = saved.model ?? record.lastModel;
		return { ...saved, model, thinking: saved.thinking ?? (model === record.lastModel ? record.lastThinking : undefined) };
	};

	// A local resource ID can outlive the engine ID assigned on first use.
	// Serialize writes per record and resolve its native ID at execution time.
	const titleWrites = new WeakMap<RecordEntry, Promise<true | 'pending'>>();

	const notifySessionTitleChanged = (record: RecordEntry, custom?: boolean): void => {
		void Promise.resolve(vscode.commands.executeCommand('_aexus.notifySessionTitleChanged', {
			resource: resource(record).toString(),
			label: record.label,
			custom,
		})).catch(() => undefined);
	};

	const isPlaceholderSessionLabel = (label: string): boolean => {
		const trimmed = label.trim();
		if (!trimmed) { return true; }
		return /^(?:Codex|Claude|Antigravity|Cline|Pi|DSH)\s+Session\s+[0-9a-f-]{6,}$/i.test(trimmed)
			|| /^Antigravity\s*·\s*/i.test(trimmed)
			|| /^New\s+(?:Chat|Session|Conversation)$/i.test(trimmed)
			|| /^(?:https?:\/\/|(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)|[a-z][a-z0-9+.-]*:\/\/)/i.test(trimmed)
			|| /(?:[?&#]|^|\s)(?:tkn|aexusViewId|aexusViewPort|aexusRemote)=/i.test(trimmed);
	};

	const applyExternalTitle = (record: RecordEntry, nextLabel: string, updatedAt: number, custom: boolean): boolean => {
		if (record.secretary || record.pendingTitle || titleWrites.has(record)) { return false; }
		const trimmed = nextLabel.trim();
		if (!trimmed || trimmed === record.label || isPlaceholderSessionLabel(trimmed)) { return false; }
		if (isSupersededStaleTitle(record, trimmed)) { return false; }
		if (!custom && (record.customLabel || (!isPlaceholderSessionLabel(record.label) && record.label !== record.initialTitle))) {
			return false;
		}
		const lastUpdated = record.labelUpdatedAt ?? 0;
		if (lastUpdated > 0 && updatedAt < lastUpdated) { return false; }
		record.label = trimmed;
		if (custom) {
			record.customLabel = true;
			record.supersededLabels = undefined;
		}
		record.labelUpdatedAt = Math.max(lastUpdated, updatedAt || Date.now());
		if (trimmed !== record.initialTitle) { record.initialTitle = undefined; }
		updateItem(record);
		notifySessionTitleChanged(record, Boolean(record.customLabel));
		return true;
	};

	const findLocalRecord = (engine: string, id: string): RecordEntry | undefined => {
		const direct = records.get(key(engine, id));
		return (direct && !direct.cloudProjectUri)
			? direct
			: [...records.values()].find(record => record.engine === engine && record.id === id && !record.cloudProjectUri);
	};
	const updateFromScan = (record: RecordEntry, session: NativeSession) => {
		const prevLabel = record.label;
		const prevCustomLabel = record.customLabel;
		const prevLabelUpdatedAt = record.labelUpdatedAt ?? 0;
		const prevSupersededLabels = record.supersededLabels;
		const sessionUpdatedAt = session.updated || 0;
		const incomingLabel = session.label?.trim() || '';
		const canAdoptNativeLabel = !record.secretary
			&& !record.pendingTitle
			&& !titleWrites.has(record)
			&& Boolean(incomingLabel)
			&& (!isPlaceholderSessionLabel(incomingLabel) || !prevLabel.trim())
			&& !isSupersededStaleTitle(record, incomingLabel)
			&& (prevLabelUpdatedAt === 0 || sessionUpdatedAt >= prevLabelUpdatedAt)
			&& (!prevCustomLabel || (Boolean(session.customLabel) && incomingLabel !== prevLabel));
		const label = canAdoptNativeLabel ? incomingLabel : record.label;
		const customLabel = canAdoptNativeLabel ? (Boolean(session.customLabel) || prevCustomLabel) : prevCustomLabel;
		const labelChanged = label !== prevLabel;
		const labelUpdatedAt = labelChanged
			? Math.max(prevLabelUpdatedAt, sessionUpdatedAt || Date.now())
			: record.labelUpdatedAt;
		const supersededLabels = (canAdoptNativeLabel && labelChanged) ? undefined : prevSupersededLabels;
		if (canAdoptNativeLabel && label !== record.initialTitle) { record.initialTitle = undefined; }
		const { attachedSidebar, attachedProjectUri, preserveSessionId } = record;
		Object.assign(record, session, {
			label,
			customLabel,
			labelUpdatedAt,
			supersededLabels,
			provisional: session.provisional ?? record.provisional,
			attachedSidebar, attachedProjectUri, preserveSessionId,
			...(attachedSidebar && { parentId: undefined, readOnly: false }),
		});
		if (labelChanged) {
			updateItem(record);
			notifySessionTitleChanged(record, Boolean(record.customLabel));
		}
	};
	const accept = (engine: string, session: NativeSession): RecordEntry => {
		const existing = findLocalRecord(engine, session.id);
		if (existing) {
			updateFromScan(existing, { ...session, updated: Math.max(existing.updated, session.updated) });
			restoreSecretary(existing);
			return existing;
		}
		// If a cloud record happened to occupy the plain key, relocate it to its cloud-namespaced key so local accept never overwrites it
		const sessionKey = key(engine, session.id);
		const direct = records.get(sessionKey);
		if (direct && direct.cloudProjectUri) {
			const existingCloudAuth = recordCloudAuthority(direct);
			if (existingCloudAuth) {
				records.delete(sessionKey);
				records.set(`cloud:${existingCloudAuth}:${sessionKey}`, direct);
			}
		}
		const record: RecordEntry = { ...session, engine, resourceId: session.id };
		restoreSecretary(record);
		records.set(sessionKey, record);
		return record;
	};

	// Lease lifetime controls concurrency. Only real engine progress controls the badge.
	const working = new WeakSet<object>();
	const plans = new WeakMap<object, SessionProgress>();
	const liveOthers = new OtherLiveSessions();
	context.subscriptions.push(liveOthers);
	const liveCodex = new CodexLiveSessions();
	const recentUpdates = new Map<string, number>();
	const sources = [liveCodex, new AcpLiveSessions(), liveOthers];
	const externalTurns = new Map<RecordEntry, LiveSession>();
	const ownedTurns = new Set<RecordEntry>();
	const activityFor = (record: RecordEntry) => {
		const lease = turnCoordinator.get(identity(record));
		if (lease) { return working.has(lease) ? 'running' : 'waiting'; }
		return record.preparingOrSending ? 'waiting' : externalTurns.get(record)?.activity;
	};
	const describeActivity = (record: RecordEntry) => {
		const activity = activityFor(record);
		const live = externalTurns.get(record);
		const parentId = live?.parentId ?? record.parentId;
		const parent = parentId && live ? { ...record, engine: live.parentEngine ?? record.engine, parentId } : record;
		return {
			...describe(record), running: activity === 'running', waiting: activity === 'waiting',
			externalTurn: !!live, model: live?.model ?? record.lastModel, agentName: live?.agentName,
			...(!record.attachedSidebar && { parentId, parentResource: parentResource(parent) }),
			taskId: live?.taskId, nativePending: live?.nativePending, wakeAt: live?.wakeAt,
		};
	};
	let liveProbe: Promise<void> | undefined;
	let lastLiveProbe = 0;
	const refreshLiveSessions = () => {
		liveProbe ??= Promise.all(sources.map(source => source.active().catch(() => []))).then(batches => {
			lastLiveProbe = Date.now();
			let titlesChanged = false;
			recentUpdates.clear();
			for (const [id, updated] of liveCodex.recentUpdates) {
				const record = findLocalRecord('codex', id);
				if (!record || record.secretary) { continue; }
				record.updated = Math.max(record.updated, updated);
				recentUpdates.set(resource(record).toString(), record.updated);
			}
			for (const [id, titleEntry] of liveCodex.recentTitles) {
				const record = findLocalRecord('codex', id);
				if (!record) { continue; }
				if (applyExternalTitle(record, titleEntry.label, titleEntry.updatedAt, titleEntry.custom)) {
					titlesChanged = true;
				}
			}
			externalTurns.clear();
			// Workers are a live projection. They must never be saved into the
			// project catalogue or mistaken for manually nested conversations.
			const unique = new Map<string, LiveSession>();
			for (const live of batches.flat()) {
				const id = key(live.engine, live.id);
				if (!unique.has(id) || !live.taskId) { unique.set(id, live); }
			}
			for (const live of unique.values()) {
				const { engine, id, cwd, label, created, updated, file, customLabel } = live;
				const existing = findLocalRecord(engine, id);
				if (!isProjectSession(existing ?? live)) { continue; }
				const record: RecordEntry = existing ?? (live.parentId
					? { ...live, readOnly: true }
					: accept(engine, { id, cwd, label, created, updated, file, ...(customLabel && { customLabel: true }) }));
				if (existing && applyExternalTitle(existing, label, updated, Boolean(customLabel))) {
					titlesChanged = true;
				}
				if (isRecordTurnActive(record)) { continue; }
				record.updated = Math.max(record.updated, updated);
				externalTurns.set(record, live);
			}
			if (titlesChanged) {
				void save();
			}
		}).finally(() => { liveProbe = undefined; });
		return withCleanTimeout(liveProbe, 750, undefined);
	};

	const item = (record: RecordEntry): vscode.ChatSessionItem => {
		const result = controllers.get(record.engine)!.createChatSessionItem(resource(record), record.label);
		result.description = formatRecordProjectLabel(record);
		result.metadata = {
			workingDirectoryPath: record.cwd,
			...(record.attachedProjectUri || record.cloudProjectUri ? { aexusProjectUri: recordProjectUri(record).toString() } : {}),
			nativeSessionId: record.id,
			provisional: record.provisional ?? false,
			aexusParentSessionResource: parentResource(record)?.toString(),
			aexusSessionReadOnly: record.readOnly ?? false,
		};
		const recordBusy = isRecordBusy(record);
		result.timing = { created: record.created, lastRequestEnded: recordBusy ? undefined : record.updated };
		result.status = recordBusy ? vscode.ChatSessionStatus.InProgress : vscode.ChatSessionStatus.Completed;
		return result;
	};

	const updateItem = (record: RecordEntry) => {
		if (isProjectSession(record)) {
			controllers.get(record.engine)?.items.add(item(record));
		}
	};
	const projectSessions = (engine: string) => [...records.values()].filter(record => record.engine === engine && isProjectSession(record));
	const sidebarHost = (record: RecordEntry) => {
		const uri = recordProjectUri(record);
		return isCloudUri(uri) ? normalizeCloudAuthority(uri.authority) : undefined;
	};
	const catalogVisible = (record: RecordEntry) => (!record.parentId || record.attachedSidebar === true) && isProjectSession(record);
	const refresh = (engine: string) => {
		const controller = controllers.get(engine);
		if (controller) {
			controller.items.replace(projectSessions(engine).map(item));
		}
	};

	const runtime = (engine: string, silent = false): EngineRuntime => {
		const definition = available.find(entry => entry.id === engine);
		if (!definition) {
			throw new Error(vscode.l10n.t('Unknown agent engine: {0}', engine));
		}
		if (!definition.command) {
			const msg = formatMissingEngineMessage(engine, available);
			if (!silent) {
				promptConfigureCliPaths(msg);
			}
			throw new Error(msg);
		}
		let result = runtimes.get(engine);
		if (!result) {
			result = definition.create(definition.command);
			runtimes.set(engine, result);
			if (result.onDidChangeSessions) {
				runtimeSessionSubs.get(engine)?.dispose();
				runtimeSessionSubs.set(engine, result.onDidChangeSessions(sessions => {
					for (const session of sessions) {
						const record = accept(engine, session);
						updateItem(record);
						void publishHistory(record).catch(error => console.warn(error));
					}
					void save();
				}));
			}
		}
		return result;
	};

	const acceptCloud = (engine: string, session: NativeSession, target: CloudHostTarget, fallbackCloudUri?: string): RecordEntry => {
		const cloudKey = `cloud:${target.authority}:${key(engine, session.id)}`;
		const existingCloud = records.get(cloudKey)
			?? [...records.values()].find(record => record.engine === engine && record.id === session.id && recordCloudAuthority(record) === target.authority);
		const computedCloudUri = session.cwd?.trim()
			? remoteNativePathToCloudUri(target.alias, session.cwd, target.os)
			: fallbackCloudUri;
		if (existingCloud) {
			updateFromScan(existingCloud, session);
			existingCloud.cloudProjectUri = computedCloudUri ?? existingCloud.cloudProjectUri;
			return existingCloud;
		}
		const localCollision = records.get(key(engine, session.id))
			?? [...records.values()].find(record => record.engine === engine && (record.resourceId === session.id || record.id === session.id) && !record.cloudProjectUri);
		const sessionKey = localCollision ? cloudKey : key(engine, session.id);
		const record: RecordEntry = {
			...session,
			engine,
			...(localCollision ? { resourceId: `cloud-${target.authority}-${session.id}` } : {}),
			cloudProjectUri: computedCloudUri,
		};
		records.set(sessionKey, record);
		return record;
	};

	const ensureRecordCloudReady = async (record: RecordEntry, forceRefresh = false): Promise<CloudHostTarget | undefined> => {
		if (!record.cloudProjectUri) {
			return undefined;
		}
		const parsed = parseCloudProjectUri(record.cloudProjectUri);
		if (!parsed) {
			return undefined;
		}
		const target = await resolveCloudHostTarget(parsed.authority, forceRefresh);
		const expectedRemoteCwd = toRemoteNativePath(parsed.path || '/', target.os, target.remoteHome);
		let mutated = false;
		if (isLegacyCloudBridgeCwd(record.cwd)) {
			record.cwd = expectedRemoteCwd;
			record.provisional = true;
			if (record.engine === 'codex' || record.engine === 'cline' || record.engine === 'dsh' || record.engine === 'antigravity' || record.engine === 'kilo' || record.engine === 'opencode') {
				record.unmaterialized = true;
			}
			record.file = undefined;
			mutated = true;
		} else if ((record.cwd.startsWith('~') || record.cwd.startsWith('/~')) && target.remoteHome) {
			record.cwd = expectedRemoteCwd;
			mutated = true;
		}
		if (mutated) {
			await save();
		}
		return target;
	};

	const resolveRemoteEngineInfo = async (
		shortEngine: string,
		target: CloudHostTarget,
		forceRefresh = false,
	): Promise<{ target: CloudHostTarget; command?: string; probeError?: string }> => {
		const probe = await probeRemoteEngines(target, forceRefresh);
		return {
			target: probe.target,
			command: probe.ok ? probe.executables[shortEngine] : undefined,
			probeError: probe.ok ? undefined : (probe.error || vscode.l10n.t('SSH connection failed')),
		};
	};

	const syncRecordCwdWithTarget = (record: RecordEntry, target: CloudHostTarget): void => {
		const parsed = parseCloudProjectUri(record.cloudProjectUri);
		if (!parsed) {
			return;
		}
		const nextRemoteCwd = toRemoteNativePath(parsed.path || '/', target.os, target.remoteHome);
		if (record.cwd !== nextRemoteCwd && (isLegacyCloudBridgeCwd(record.cwd) || record.cwd.startsWith('~') || record.cwd.startsWith('/~') || (target.os === 'windows' && record.cwd.startsWith('/')))) {
			record.cwd = nextRemoteCwd;
		}
	};

	const hasActiveTurnForCloudPool = (authority: string, shortEngine: string): boolean => {
		for (const rec of ownedTurns) {
			if (rec.engine === shortEngine && recordCloudAuthority(rec) === authority) {
				return true;
			}
		}
		for (const rec of records.values()) {
			if (rec.engine === shortEngine && recordCloudAuthority(rec) === authority && isRecordTurnActive(rec)) {
				return true;
			}
		}
		return false;
	};

	const touchCloudRuntimeIdle = (poolKey: string, authority: string, shortEngine: string): void => {
		cloudRuntimeReaper.touch(
			poolKey,
			CLOUD_RUNTIME_IDLE_TTL_MS,
			() => !hasActiveTurnForCloudPool(authority, shortEngine),
			() => {
				const current = cloudRuntimes.get(poolKey);
				if (!current) {
					return;
				}
				current.sub?.dispose();
				current.runtime.dispose();
				cloudRuntimes.delete(poolKey);
			},
		);
	};

	const runtimeForCloud = (shortEngine: string, target: CloudHostTarget, command: string): EngineRuntime => {
		const definition = available.find(entry => entry.id === shortEngine);
		if (!definition) {
			throw new Error(`Unknown Coding Agent engine: ${shortEngine}`);
		}
		const poolKey = `${target.authority}::${shortEngine}`;
		const existing = cloudRuntimes.get(poolKey);
		if (existing && existing.command === command && existing.os === target.os && existing.alias === target.alias) {
			touchCloudRuntimeIdle(poolKey, target.authority, shortEngine);
			return existing.runtime;
		}
		if (existing) {
			cloudRuntimeReaper.cancel(poolKey);
			existing.sub?.dispose();
			existing.runtime.dispose();
			cloudRuntimes.delete(poolKey);
		}
		const created = definition.create(command, target);
		const sub = created.onDidChangeSessions?.(sessions => {
			for (const session of sessions) {
				const record = acceptCloud(shortEngine, session, target);
				updateItem(record);
				void publishHistory(record).catch(error => console.warn(error));
			}
			void save();
		});
		cloudRuntimes.set(poolKey, {
			runtime: created,
			sub,
			command,
			os: target.os,
			alias: target.alias,
			authority: target.authority,
		});
		touchCloudRuntimeIdle(poolKey, target.authority, shortEngine);
		return created;
	};

	const runtimeForRecord = async (record: RecordEntry, options?: { forceProbe?: boolean }): Promise<{ engine: EngineRuntime; remoteTarget?: CloudHostTarget }> => {
		if (!record.cloudProjectUri) {
			await ensureEngineCommand(record.engine);
			return { engine: runtime(record.engine) };
		}
		const target = await ensureRecordCloudReady(record, Boolean(options?.forceProbe));
		if (!target) {
			throw new Error(vscode.l10n.t('Invalid Cloud Project URI for this conversation.'));
		}
		const info = await resolveRemoteEngineInfo(record.engine, target, Boolean(options?.forceProbe));
		syncRecordCwdWithTarget(record, info.target);
		if (!info.command) {
			const msg = formatMissingRemoteEngineMessage(record.engine, info.target.alias, available, info.probeError);
			promptConfigureCloudHost(msg, info.target.alias, Boolean(info.probeError));
			throw new Error(msg);
		}
		return { engine: runtimeForCloud(record.engine, info.target, info.command), remoteTarget: info.target };
	};

	const tryRuntimeForRecord = async (record: RecordEntry): Promise<{ engine: EngineRuntime; remoteTarget?: CloudHostTarget } | undefined> => {
		if (!record.cloudProjectUri) {
			const cmd = await ensureEngineCommand(record.engine);
			if (!cmd) {
				return undefined;
			}
			return { engine: runtime(record.engine) };
		}
		const target = await ensureRecordCloudReady(record).catch(() => undefined);
		if (!target) {
			return undefined;
		}
		const info = await resolveRemoteEngineInfo(record.engine, target).catch(() => undefined);
		if (!info?.command) {
			return undefined;
		}
		syncRecordCwdWithTarget(record, info.target);
		return { engine: runtimeForCloud(record.engine, info.target, info.command), remoteTarget: info.target };
	};

	const notifyCloudProjectMutated = (cloudProjectUri: string | undefined) => {
		if (!cloudProjectUri) {
			return;
		}
		void Promise.resolve(vscode.commands.executeCommand('aexus.ade.cloudProjectDidMutate', cloudProjectUri)).catch(() => undefined);
	};

	const capsSignature = (c: EngineRuntimeCapabilities | undefined): string => {
		const thinkingSig = c?.thinkingLevelsByModel
			? Object.entries(c.thinkingLevelsByModel)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([modelId, levels]) => `${modelId}=${levels.join('/')}`)
				.join(',')
			: '';
		return `${c?.defaultModel ?? ''}:${c?.defaultThinking ?? ''}:${(c?.models ?? []).map(m => `${m.id}=${m.name}|${m.description ?? ''}`).join(',')}:${(c?.modes ?? []).map(m => `${m.id}=${m.name}|${m.description ?? ''}`).join(',')}:${(c?.commands ?? []).map(cmd => `${cmd.name}|${cmd.description ?? ''}`).join(',')}:${thinkingSig}`;
	};

	const mergeRuntimeCaps = (prev: EngineRuntimeCapabilities | undefined, next: EngineRuntimeCapabilities | undefined): EngineRuntimeCapabilities => {
		const mergedThinking: Record<string, string[]> = {};
		if (prev?.thinkingLevelsByModel) {
			for (const [modelId, levels] of Object.entries(prev.thinkingLevelsByModel)) {
				mergedThinking[modelId] = [...levels];
			}
		}
		if (next?.thinkingLevelsByModel) {
			for (const [modelId, levels] of Object.entries(next.thinkingLevelsByModel)) {
				mergedThinking[modelId] = [...levels];
			}
		}
		return {
			defaultModel: next?.defaultModel?.trim() || prev?.defaultModel?.trim() || undefined,
			defaultThinking: next?.defaultThinking ?? (next?.defaultModel && next.defaultModel !== prev?.defaultModel ? undefined : prev?.defaultThinking),
			models: next?.models !== undefined
				? next.models.map(m => ({ ...m }))
				: (prev?.models !== undefined ? prev.models.map(m => ({ ...m })) : undefined),
			modes: next?.modes !== undefined
				? next.modes.map(m => ({ ...m }))
				: (prev?.modes !== undefined ? prev.modes.map(m => ({ ...m })) : undefined),
			commands: next?.commands !== undefined
				? next.commands.map(cmd => ({ ...cmd }))
				: (prev?.commands !== undefined ? prev.commands.map(cmd => ({ ...cmd })) : undefined),
			...(Object.keys(mergedThinking).length > 0 ? { thinkingLevelsByModel: mergedThinking } : {}),
		};
	};

	const capsKeyFor = (shortEng: string, cwd: string, authority?: string): string =>
		authority ? `cloud:${normalizeCloudAuthority(authority)}:${shortEng}:${cwd}` : `${shortEng}:${cwd}`;

	const capsWildcardKeyFor = (shortEng: string, authority?: string): string =>
		authority ? `cloud:${normalizeCloudAuthority(authority)}:${shortEng}:*` : `${shortEng}:*`;

	const getCachedRuntimeCaps = (shortEng: string, cwd: string, authority?: string): EngineRuntimeCapabilities =>
		mergeRuntimeCaps(runtimeCapsCache.get(capsWildcardKeyFor(shortEng, authority)), runtimeCapsCache.get(capsKeyFor(shortEng, cwd, authority)));

	const commitRuntimeCaps = (shortEngine: string, cwd: string, incoming: EngineRuntimeCapabilities | undefined, authority?: string): { caps: EngineRuntimeCapabilities; changed: boolean } => {
		const cacheKey = capsKeyFor(shortEngine, cwd, authority);
		const wildcardKey = capsWildcardKeyFor(shortEngine, authority);
		const prevMerged = getCachedRuntimeCaps(shortEngine, cwd, authority);
		const prevSig = capsSignature(prevMerged);
		const mergedForCwd = mergeRuntimeCaps(runtimeCapsCache.get(cacheKey), incoming);
		const mergedWildcard = mergeRuntimeCaps(runtimeCapsCache.get(wildcardKey), incoming);
		runtimeCapsCache.set(cacheKey, mergedForCwd);
		runtimeCapsCache.set(wildcardKey, mergedWildcard);
		const effective = mergeRuntimeCaps(mergedWildcard, mergedForCwd);
		const nextSig = capsSignature(effective);
		const changed = nextSig !== prevSig;
		if (changed) {
			persistRuntimeCaps();
			const engineSessionType = `aexus-${shortEngine}`;
			providerOptionsChangeEmitters.get(engineSessionType)?.fire();
			const tracked = inputStatesByType.get(engineSessionType);
			if (tracked && tracked.size > 0) {
				void computeOptionGroupsForResource(engineSessionType).then(groups => {
					for (const inputState of tracked) {
						if (!inputState.sessionResource) {
							inputState.groups = groups;
						}
					}
				}).catch(() => undefined);
			}
		}
		return { caps: effective, changed };
	};

	const fetchRuntimeCaps = async (
		shortEngine: string,
		cwd: string,
		record?: RecordEntry,
		explicitRemoteTarget?: CloudHostTarget,
	): Promise<{ caps: EngineRuntimeCapabilities; changed: boolean }> => {
		const authority = explicitRemoteTarget?.authority ?? recordCloudAuthority(record);
		const cacheKey = capsKeyFor(shortEngine, cwd, authority);
		const existingPending = runtimeCapsPending.get(cacheKey);
		if (existingPending) {
			return existingPending;
		}
		const prev = getCachedRuntimeCaps(shortEngine, cwd, authority);
		if (!authority) {
			const cmd = await ensureEngineCommand(shortEngine);
			if (!cmd) {
				return { caps: prev, changed: false };
			}
		}
		const generation = (runtimeCapsGeneration.get(cacheKey) ?? 0) + 1;
		runtimeCapsGeneration.set(cacheKey, generation);
		const task = (async (): Promise<{ caps: EngineRuntimeCapabilities; changed: boolean }> => {
			try {
				let eng: EngineRuntime | undefined;
				if (record?.cloudProjectUri) {
					const resolved = await tryRuntimeForRecord(record);
					eng = resolved?.engine;
				} else if (explicitRemoteTarget) {
					const info = await resolveRemoteEngineInfo(shortEngine, explicitRemoteTarget).catch(() => undefined);
					if (info?.command) {
						eng = runtimeForCloud(shortEngine, info.target, info.command);
					}
				} else if (available.find(entry => entry.id === shortEngine)?.command) {
					eng = runtime(shortEngine, true);
				}
				if (eng?.getRuntimeCapabilities) {
					let settled = false;
					const probePromise = eng.getRuntimeCapabilities(cwd, record).then(lateCaps => {
						if (settled && runtimeCapsGeneration.get(cacheKey) === generation) {
							commitRuntimeCaps(shortEngine, cwd, lateCaps, authority);
						}
						return lateCaps;
					}).catch(() => undefined);
					let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
					const raced = await Promise.race([
						probePromise,
						new Promise<undefined>(resolve => {
							timeoutHandle = setTimeout(() => resolve(undefined), 12000);
						}),
					]).finally(() => {
						if (timeoutHandle !== undefined) {
							clearTimeout(timeoutHandle);
						}
					});
					settled = true;
					runtimeCapsRefreshedAt.set(cacheKey, Date.now());
					if (raced && runtimeCapsGeneration.get(cacheKey) === generation) {
						return commitRuntimeCaps(shortEngine, cwd, raced, authority);
					}
				}
			} catch { /* Fall back to cached runtime capabilities. */ }
			return { caps: getCachedRuntimeCaps(shortEngine, cwd, authority), changed: false };
		})().finally(() => {
			runtimeCapsPending.delete(cacheKey);
		});
		runtimeCapsPending.set(cacheKey, task);
		return task;
	};

	const localPathKey = (cwd: string) => process.platform === 'darwin' || process.platform === 'win32' ? cwd.toLowerCase() : cwd;
	const list = async (engine: string, token: vscode.CancellationToken, projectCwd?: string): Promise<RecordEntry[]> => {
		const definition = available.find(entry => entry.id === engine);
		if (!definition?.command) {
			refresh(engine);
			return projectSessions(engine).sort((a, b) => b.updated - a.updated);
		}
		const realProjectCwd = projectCwd ? await fs.realpath(projectCwd).catch(() => undefined) : undefined;
		const aliasRoot = realProjectCwd && realProjectCwd !== projectCwd ? localPathKey(realProjectCwd) : undefined;
		const discovered = await runtime(engine).list(token, projectCwd);
		const discoveredIds = new Set<string>();
		for (const session of discovered) {
			discoveredIds.add(session.id);
			if (projectCwd && aliasRoot && isEqualOrParent(localPathKey(session.cwd), aliasRoot, process.platform === 'win32')) {
				accept(engine, { ...session, cwd: path.join(projectCwd, session.cwd.slice(aliasRoot.length)) });
			} else {
				accept(engine, session);
			}
		}
		if (engine === 'antigravity' && discovered.length > 0) {
			let pruned = false;
			for (const [k, rec] of [...records.entries()]) {
				if (
					rec.engine === 'antigravity'
					&& !rec.cloudProjectUri
					&& !shouldPreserveSessionId(rec)
					&& isProjectSession(rec)
					&& !rec.provisional
					&& !rec.parentId
					&& !isRecordTurnActive(rec)
					&& !opened.has(identity(rec))
					&& !discoveredIds.has(rec.id)
				) {
					records.delete(k);
					pruned = true;
				}
			}
			if (pruned) {
				void save().catch(() => undefined);
			}
		}
		refresh(engine);
		return projectSessions(engine).sort((a, b) => b.updated - a.updated);
	};

	const defaultCwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.scheme === 'file'
		? vscode.workspace.workspaceFolders[0].uri.fsPath
		: os.homedir();

	const sessionEngine = (uri: vscode.Uri) => available.find(entry => entry.type === uri.scheme);

	const findCachedRecord = (uri: vscode.Uri): RecordEntry | undefined => {
		const engine = sessionEngine(uri)?.id;
		if (!engine) { return undefined; }
		const id = uri.path.replace(/^\/+/, '');
		const direct = records.get(key(engine, id))
			?? [...records.values()].find(entry => entry.engine === engine && (entry.resourceId === id || entry.id === id))
			?? [...externalTurns.keys()].find(entry => entry.engine === engine && entry.id === id && !externalTurns.get(entry)?.taskId);
		return direct;
	};

	const lastNotifiedOptionsSig = new Map<string, string>();


	const findLocalAntigravityCliRecord = async (id: string, token: vscode.CancellationToken): Promise<RecordEntry | undefined> => {
		if (!isLocalCliSession(id)) { return undefined; }
		const session = await findSessionById(runtime('antigravity'), id, token, defaultCwd());
		if (!session) { return undefined; }
		return session.parentId ? { ...session, engine: 'antigravity' } : accept('antigravity', session);
	};

	const getRecord = async (uri: vscode.Uri, token: vscode.CancellationToken, expectedType?: string): Promise<RecordEntry> => {
		const definition = sessionEngine(uri);
		if (!definition || (expectedType && definition.type !== expectedType)) {
			throw new Error(vscode.l10n.t('The session belongs to another provider.'));
		}
		const engine = definition.id;
		const id = uri.path.replace(/^\/+/, '');
		const record = findCachedRecord(uri)
			?? (await list(engine, token)).find(entry => entry.id === id || entry.resourceId === id)
			?? (engine === 'antigravity' ? await findLocalAntigravityCliRecord(id, token) : undefined);
		if (!record) { throw new Error(vscode.l10n.t('This engine conversation is no longer available.')); }
		return record;
	};

	const collectSavedCustomModels = (shortEng: string, targetRecord?: RecordEntry): string[] => {
		const out: string[] = [];
		const seen = new Set<string>();
		const addCustom = (m?: string) => {
			const trimmed = m?.trim();
			if (trimmed && trimmed !== 'default' && !seen.has(trimmed)) {
				seen.add(trimmed);
				out.push(trimmed);
			}
		};
		if (targetRecord) {
			addCustom(targetRecord.sessionConfig?.model);
			return out;
		}
		for (const rec of projectSessions(shortEng)) {
			addCustom(rec.sessionConfig?.model);
		}
		return out;
	};

	const buildSyntheticFastRemoteTarget = (cloudProjectUri: string): MaybeFastRemoteTarget | undefined => {
		const parsed = parseCloudProjectUri(cloudProjectUri);
		if (!parsed) {
			return undefined;
		}
		const norm = normalizeCloudAuthority(parsed.authority);
		return {
			authority: norm,
			alias: parsed.authority,
			os: 'linux',
			sshExecutable: 'ssh',
			[FAST_INITIAL_REMOTE_TARGET]: true,
		};
	};

	const scheduleBackgroundRemoteOptionFilesWarmup = (
		sessionType: string,
		sessionUri: vscode.Uri | undefined,
		rec: RecordEntry,
		shortEng: string,
		cwd: string,
	): void => {
		const authority = recordCloudAuthority(rec);
		if (!authority || !sessionUri) {
			return;
		}
		const warmKey = `${normalizeCloudAuthority(authority)}:${shortEng}:${cwd}`;
		const existing = inflightRemoteOptionsWarmups.get(warmKey);
		if (existing) {
			void existing.then(() => notifySessionOptionsUpdated(sessionType, sessionUri, true)).catch(() => undefined);
			return;
		}
		const lastAt = remoteOptionsLastProbedAt.get(warmKey) ?? 0;
		if (Date.now() - lastAt < 30_000) {
			return;
		}
		setBoundedMap(remoteOptionsLastProbedAt, warmKey, Date.now());
		const task = (async () => {
			try {
				await notifySessionOptionsUpdated(sessionType, sessionUri, true);
			} catch {
				// Ignore transient SSH warmup failures on initial open.
			} finally {
				inflightRemoteOptionsWarmups.delete(warmKey);
			}
		})();
		inflightRemoteOptionsWarmups.set(warmKey, task);
	};

	const computeOptionGroupsForResource = async (
		sessionType: string,
		sessionUri?: vscode.Uri,
		fastInitialOpen = false,
	): Promise<vscode.ChatSessionProviderOptionGroup[]> => {
		const engineType = toEngineType(sessionType);
		const shortEng = engineType.slice('aexus-'.length);
		const rec = sessionUri ? findCachedRecord(sessionUri) : undefined;
		const authority = recordCloudAuthority(rec);
		const cwd = rec?.cwd ?? lastActiveCwdByType.get(engineType) ?? defaultCwd();
		let remoteTarget: CloudHostTarget | undefined;
		if (rec?.cloudProjectUri) {
			if (fastInitialOpen) {
				remoteTarget = buildSyntheticFastRemoteTarget(rec.cloudProjectUri);
				scheduleBackgroundRemoteOptionFilesWarmup(sessionType, sessionUri, rec, shortEng, cwd);
			} else {
				remoteTarget = await ensureRecordCloudReady(rec).catch(() => undefined);
			}
		}
		const rawCaps = getCachedRuntimeCaps(shortEng, cwd, authority);
		const cfg = rec ? getSessionConfig(rec) : {};
		return toVsCodeOptionGroups(await buildOptionGroupsForSession(engineType, withSessionDefaults(engineType, cfg), cwd, {
			...rawCaps,
			customModels: collectSavedCustomModels(shortEng, rec),
			remoteTarget,
		}), engineType);
	};

	const trackInputState = (sessionType: string, controller: vscode.ChatSessionItemController, groups: vscode.ChatSessionProviderOptionGroup[]): vscode.ChatSessionInputState => {
		const state = controller.createChatSessionInputState(groups);
		let set = inputStatesByType.get(sessionType);
		if (!set) {
			set = new Set();
			inputStatesByType.set(sessionType, set);
		}
		set.add(state);
		state.onDidDispose(() => set?.delete(state));
		return state;
	};

	const notifySessionOptionsUpdated = async (sessionType: string, sessionUri: vscode.Uri, refreshGroups = false) => {
		const groups = await computeOptionGroupsForResource(sessionType, sessionUri);
		const optionsMap = toSessionOptionsRecord(groups);
		const sig = `${sessionType}:${groups.map(g => `${g.id}=${g.selected?.id ?? ''}[${g.items.length}]`).join('|')}`;
		const resourceKey = sessionUri.toString();
		if (!refreshGroups && lastNotifiedOptionsSig.get(resourceKey) === sig) {
			return;
		}
		setBoundedMap(lastNotifiedOptionsSig, resourceKey, sig);
		if (refreshGroups) {
			providerOptionsChangeEmitters.get(sessionType)?.fire();
		}
		optionChangeEmitters.get(sessionType)?.fire({
			resource: sessionUri,
			updates: Object.entries(optionsMap).map(([optionId, value]) => ({ optionId, value })),
		});
		const tracked = inputStatesByType.get(sessionType);
		if (tracked) {
			for (const inputState of tracked) {
				if (!inputState.sessionResource || inputState.sessionResource.toString() === resourceKey) {
					inputState.groups = groups;
				}
			}
		}
	};

	const scheduleRuntimeCapsRefresh = (shortEng: string, cwd: string, record: RecordEntry | undefined, sessionType: string, sessionUri?: vscode.Uri, force = false): void => {
		// DSH persists even an empty capability probe as a real conversation.
		// Discover options on the user's session instead of creating one at startup.
		if (shortEng === 'dsh' && (!record || record.unmaterialized || record.provisional)) { return; }
		const authority = recordCloudAuthority(record);
		const cacheKey = capsKeyFor(shortEng, cwd, authority);
		const cached = getCachedRuntimeCaps(shortEng, cwd, authority);
		const hasModels = Boolean(cached.models && cached.models.length > 0);
		const lastAt = runtimeCapsRefreshedAt.get(cacheKey) ?? 0;
		const cooldownMs = hasModels ? 30_000 : 5_000;
		const existingPending = runtimeCapsPending.get(cacheKey);
		if (existingPending) {
			void existingPending.then(({ changed }) => {
				if (!changed) {
					return;
				}
				if (sessionUri) {
					void notifySessionOptionsUpdated(sessionType, sessionUri, true);
				} else {
					providerOptionsChangeEmitters.get(sessionType)?.fire();
				}
			});
			return;
		}
		if (!force && (Date.now() - lastAt < cooldownMs)) {
			return;
		}
		void fetchRuntimeCaps(shortEng, cwd, record).then(({ changed }) => {
			if (!changed) {
				return;
			}
			if (sessionUri) {
				void notifySessionOptionsUpdated(sessionType, sessionUri, true);
			} else {
				providerOptionsChangeEmitters.get(sessionType)?.fire();
			}
			const engineSessionType = `aexus-${shortEng}`;
			if (sessionType !== engineSessionType) {
				providerOptionsChangeEmitters.get(engineSessionType)?.fire();
			}
		});
	};

	const applyOptionUpdates = async (
		sessionType: string,
		sessionUri: vscode.Uri,
		updates: ReadonlyArray<{ optionId: string; value: string | vscode.ChatSessionProviderOptionItem | undefined }>,
		fromUiPicker = false,
	): Promise<void> => {
		const record = findCachedRecord(sessionUri);
		if (!record) {
			return;
		}

		let anyChanged = false;
		let modelChanged = false;
		let thinkingAutoClamped = false;
		const previous = { ...getSessionConfig(record) };
		const targetCfg = (record.sessionConfig ??= {});
		const engineType = toEngineType(record.engine);
		const autonomous = isAutonomousModeEnabled();
		const defaultModeForEngine = resolveDefaultModeForEngine(engineType, autonomous);
		const defaultPermissionsForEngine = resolveDefaultPermissionsForEngine(engineType, autonomous);
		const defaultSandboxForEngine = resolveDefaultSandboxForEngine(autonomous);

		for (const { optionId, value: rawValue } of updates) {
			const value = typeof rawValue === 'string' ? rawValue : rawValue?.id;
			switch (optionId) {
				case 'model': {
					const next = value || 'default';
					if ((previous.model || 'default') !== next) {
						targetCfg.model = next;
						anyChanged = true;
						modelChanged = true;
					}
					break;
				}
				case 'thinking': {
					const next = value || 'default';
					if ((previous.thinking || 'default') !== next) {
						targetCfg.thinking = next;
						anyChanged = true;
					}
					break;
				}
				case 'mode': {
					const next = value || defaultModeForEngine;
					const prev = targetCfg.mode && targetCfg.mode !== 'default' ? targetCfg.mode : defaultModeForEngine;
					if (prev !== next) {
						targetCfg.mode = next;
						anyChanged = true;
					}
					break;
				}
				case 'permissions': {
					const next = value || defaultPermissionsForEngine;
					const prev = targetCfg.permissionMode && targetCfg.permissionMode !== 'default' ? targetCfg.permissionMode : defaultPermissionsForEngine;
					if (prev !== next) {
						targetCfg.permissionMode = next;
						anyChanged = true;
					}
					break;
				}
				case 'sandbox': {
					const next = value || defaultSandboxForEngine;
					const prev = targetCfg.sandboxMode && targetCfg.sandboxMode !== 'default' ? targetCfg.sandboxMode : defaultSandboxForEngine;
					if (prev !== next) {
						targetCfg.sandboxMode = next;
						anyChanged = true;
					}
					break;
				}
				case 'webSearch': {
					const next = value || 'enabled';
					if ((targetCfg.webSearch || 'enabled') !== next) {
						targetCfg.webSearch = next;
						anyChanged = true;
					}
					break;
				}
			}
		}

		if (!anyChanged) {
			return;
		}

		// Switching to a model with a lower maximum must not discard the
		// previous model's chosen effort when the user switches back.
		if (modelChanged) {
			const defaultModel = getCachedRuntimeCaps(record.engine, record.cwd, recordCloudAuthority(record)).defaultModel;
			const modelKey = (model?: string) => model && model !== 'default' ? model : defaultModel || 'default';
			const remembered = targetCfg.thinkingByModel ??= {};
			remembered[modelKey(previous.model)] = previous.thinking || 'default';
			if (!updates.some(update => update.optionId === 'thinking')) {
				targetCfg.thinking = remembered[modelKey(targetCfg.model)] ?? previous.thinking;
			}
		}
		if (targetCfg.thinking && targetCfg.thinking !== 'default') {
			const authority = recordCloudAuthority(record);
			const rawCaps = getCachedRuntimeCaps(record.engine, record.cwd, authority);
			const remoteTarget = record.cloudProjectUri
				? await ensureRecordCloudReady(record).catch(() => undefined)
				: undefined;
			const catalog = await discoverEngineModelCatalog(
				engineType,
				record.cwd,
				rawCaps.models ?? [],
				rawCaps.defaultModel,
				collectSavedCustomModels(record.engine, record),
				remoteTarget,
				rawCaps.thinkingLevelsByModel,
			);
			const effectiveModel = targetCfg.model && targetCfg.model !== 'default'
				? targetCfg.model
				: catalog.defaultModel;
			const supported = resolveSupportedThinkingLevelsForModel(engineType, effectiveModel, catalog.thinkingLevelsByModel);
			const clamped = clampThinkingLevelForModel(targetCfg.thinking, supported) ?? 'default';
			if (clamped !== targetCfg.thinking) {
				targetCfg.thinking = clamped;
				thinkingAutoClamped = true;
			}
		}

		await save();

		if (!fromUiPicker || modelChanged || thinkingAutoClamped) {
			await notifySessionOptionsUpdated(sessionType, sessionUri, true);
		} else {
			providerOptionsChangeEmitters.get(sessionType)?.fire();
			const groups = await computeOptionGroupsForResource(sessionType, sessionUri);
			setBoundedMap(
				lastNotifiedOptionsSig,
				sessionUri.toString(),
				`${sessionType}:${groups.map(g => `${g.id}=${g.selected?.id ?? ''}[${g.items.length}]`).join('|')}`,
			);
		}

	};


	const historyReferences = (turn: HistoryEntry, record: RecordEntry): vscode.ChatPromptReference[] => {
		const fileUri = (file: string) => record.cloudProjectUri
			? recordProjectUri(record).with({ path: file.replace(/\\/g, '/') }) : vscode.Uri.file(file);
		const refs: vscode.ChatPromptReference[] = [];
		for (const image of turn.images ?? []) {
			const mime = /^data:image\/([a-z0-9.+-]+);base64,/i.exec(image);
			const id = `aexus-image:${turn.id}:${refs.length}`;
			const name = `Image ${refs.length + 1}.${mime?.[1] ?? (path.extname(image).slice(1) || 'png')}`;
			if (mime) { refs.push({ id, name, value: image }); }
			else if (path.isAbsolute(image) || path.win32.isAbsolute(image)) { refs.push({ id, name, value: fileUri(image) }); }
		}
		for (const file of turn.files ?? []) {
			refs.push({ id: `file:${file}`, name: path.win32.basename(file), value: fileUri(file) });
		}
		return refs;
	};
	const history = (turns: HistoryEntry[], participant: string, record: RecordEntry): Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> => turns.map((turn, i) => {
		if (turn.task) {
			const { id, name, status } = turn.task;
			const event = new vscode.ChatToolInvocationPart('aexus.antigravity.taskEvent', `${id}/${turn.id}`);
			const label = status === status.toUpperCase() ? vscode.l10n.t('Checked task {0}', name) : `${name} ${status}`;
			event.invocationMessage = event.pastTenseMessage = label;
			event.isComplete = event.isConfirmed = true;
			event.toolSpecificData = { input: id, output: status };
			return new vscode.ChatResponseTurn2([event], {}, participant);
		}
		if (turn.role === 'assistant') {
			// Consecutive history entries are complete messages. The renderer
			// concatenates markdown parts without adding paragraph boundaries.
			const parts: Array<vscode.ChatResponseThinkingProgressPart | vscode.ChatResponseMarkdownPart> = [];
			const thinkingBlocks = normalizeHistoryThinkingBlocks(turn.thinking);
			const baseId = turn.id || `history-${i}`;
			for (let idx = 0; idx < thinkingBlocks.length; idx++) {
				parts.push(new vscode.ChatResponseThinkingProgressPart(thinkingBlocks[idx], `${baseId}-thinking-${idx}`));
			}
			const prev = turns[i - 1];
			const separator = prev?.role === 'assistant' && !prev.task && Boolean(prev.text) ? '\n\n' : '';
			if (turn.text || parts.length === 0) {
				parts.push(new vscode.ChatResponseMarkdownPart(separator + turn.text));
			}
			return new vscode.ChatResponseTurn2(parts, {}, participant);
		}
		const request = restoreHistoryAttachments({ ...turn, text: visiblePrompt(turn.text, record.secretaryTemplate) });
		return new vscode.ChatRequestTurn2(request.text, undefined, historyReferences(request, record), participant, [], undefined, turn.id, undefined, undefined, turn.isSystemInitiated);
	});

	const publishHistory = async (record: RecordEntry): Promise<void> => {
		const entry = opened.get(identity(record));
		if (entry && !isRecordBusy(record)) {
			const resolved = await tryRuntimeForRecord(record);
			if (resolved) {
				const turns = await resolved.engine.history(record, entry.cancellation.token);
				if (opened.get(identity(record)) === entry) {
					entry.changed.fire(history(turns, `aexus-${record.engine}`, record));
				}
			}
		}
	};

	const { handleDirectSlashCommand } = createSlashCommandHandlers({
		available,
		opened,
		identity,
		getSessionConfig,
		fetchRuntimeCaps,
		computeOptionGroupsForResource,
		applyOptionUpdates: (sessionType, sessionUri, updates) => applyOptionUpdates(sessionType, sessionUri, updates),
		runtimeForRecord,
		tryRuntimeForRecord,
		syncRecordStorageKey,
		clearStaleTurnCaches: (record, prevId) => {
			const idKey = identity(record);
			lastTurnReplies.delete(idKey);
			lastTurnErrors.delete(idKey);
			lastTurnReplies.delete(key(record.engine, prevId));
			lastTurnErrors.delete(key(record.engine, prevId));
		},
		save,
	});

	const renameRecord = (record: RecordEntry, title: string, flushDraft = false): Promise<true | 'pending'> => {
		const previous = titleWrites.get(record);
		const optimistic = !flushDraft && !deleting.has(record) && findCachedRecord(resource(record)) === record;
		const prevLabel = record.label;
		const prevCustomLabel = record.customLabel;
		const prevInitialTitle = record.initialTitle;
		const prevPendingTitle = record.pendingTitle;
		const prevLabelUpdatedAt = record.labelUpdatedAt;
		const prevSupersededLabels = record.supersededLabels;
		const nextSupersededLabels = recordSupersededLabel(prevSupersededLabels, prevLabel, title);
		const optimisticAt = Math.max(Date.now(), (prevLabelUpdatedAt ?? 0) + 1);
		if (optimistic) {
			record.label = title;
			record.customLabel = true;
			record.initialTitle = undefined;
			record.labelUpdatedAt = optimisticAt;
			record.supersededLabels = nextSupersededLabels;
			updateItem(record);
			notifySessionTitleChanged(record, true);
		}
		const taskRef: { current?: Promise<true | 'pending'> } = {};
		const task = (async (): Promise<true | 'pending'> => {
			try {
				if (previous) { await previous.catch(() => undefined); }
				if (deleting.has(record) || findCachedRecord(resource(record)) !== record) {
					throw new Error(vscode.l10n.t('This conversation is no longer available.'));
				}
				if (flushDraft && record.pendingTitle !== title) { return true; }
				const resolved = await runtimeForRecord(record);
				if (!resolved.engine.rename) { throw new Error(vscode.l10n.t('This engine does not support renaming conversations.')); }
				// Claude, Pi, Cline and Antigravity expose the durable record only
				// after sending. The other engines can already address a new draft.
				const defer = record.unmaterialized || (record.provisional && ['claude', 'pi', 'cline', 'antigravity'].includes(record.engine));
				if (!defer) {
					const cancel = new vscode.CancellationTokenSource();
					try {
						await resolved.engine.rename(record, title, cancel.token);
					} finally { cancel.dispose(); }
				}
				if (titleWrites.get(record) === taskRef.current) {
					record.pendingTitle = defer ? title : undefined;
					record.label = title;
					record.customLabel = true;
					record.initialTitle = undefined;
					record.labelUpdatedAt = Math.max(record.labelUpdatedAt ?? 0, Date.now());
					record.supersededLabels = nextSupersededLabels;
					updateItem(record);
					notifySessionTitleChanged(record, true);
					await save();
				}
				return defer ? 'pending' : true;
			} catch (error) {
				if (optimistic && titleWrites.get(record) === taskRef.current && record.label === title && record.labelUpdatedAt === optimisticAt) {
					record.label = prevLabel;
					record.customLabel = prevCustomLabel;
					record.initialTitle = prevInitialTitle;
					record.pendingTitle = prevPendingTitle;
					record.labelUpdatedAt = prevLabelUpdatedAt;
					record.supersededLabels = prevSupersededLabels;
					updateItem(record);
					notifySessionTitleChanged(record, Boolean(prevCustomLabel));
				}
				throw error;
			}
		})();
		taskRef.current = task;
		titleWrites.set(record, task);
		return task.finally(() => { if (titleWrites.get(record) === task) { titleWrites.delete(record); } });
	};

	const inputForTurn = async (engine: string, text: string, references: readonly vscode.ChatPromptReference[], cloudTarget?: CloudHostTarget) => {
		// Cline's ACP transcript can retain only paths, so keep pasted images beyond the OS temp directory.
		const imageDir = engine === 'cline' && context.globalStorageUri ? path.join(context.globalStorageUri.fsPath, 'images') : undefined;
		const { attachments, fileLines, sessionLines } = await extractAttachmentsAndRefs(references, cloudTarget, imageDir);
		const sections = [text];
		if (fileLines.length) { sections.push(vscode.l10n.t('Attached files:') + '\n' + fileLines.join('\n')); }
		if (sessionLines.length) { sections.push(vscode.l10n.t('Referenced sessions:') + '\n' + sessionLines.join('\n')); }
		return { text: sections.join('\n\n'), attachments };
	};

	const send = async (
		record: RecordEntry,
		sessionUri: vscode.Uri,
		request: vscode.ChatRequest,
		stream: vscode.ChatResponseStream,
		token: vscode.CancellationToken,
	): Promise<vscode.ChatResult> => {
		if (record.readOnly) { throw new Error(vscode.l10n.t('Continue this subagent from its parent conversation.')); }
		record.resourceId ??= record.id;
		const recordKey = identity(record);
		const cloudTarget = record.cloudProjectUri
			? await ensureRecordCloudReady(record)
			: undefined;

		const { command: parsedCmd, args: cmdArgText } = parseSlashRequest(request);

		const isContextResetSlashCmd = parsedCmd === 'clear' || parsedCmd === 'newtask' || parsedCmd === 'new';
		if (parsedCmd && !isContextResetSlashCmd) {
			const handledDirectly = await handleDirectSlashCommand(parsedCmd, cmdArgText, record, sessionUri, stream, token, cloudTarget);
			if (handledDirectly) {
				return {};
			}
		}

		const interruptRecord = async () => {
			const resolved = await tryRuntimeForRecord(record).catch(() => undefined);
			if (resolved?.engine.interruptTurn) {
				await resolved.engine.interruptTurn(record).catch(() => undefined);
			}
		};
		const forceKillRecord = async () => {
			const resolved = await tryRuntimeForRecord(record).catch(() => undefined);
			if (resolved?.engine.killSession) {
				await resolved.engine.killSession(record).catch(() => undefined);
			}
		};
		const lease = await turnCoordinator.acquire({
			key: recordKey,
			createCts: () => new vscode.CancellationTokenSource(),
			externalToken: token,
			interruptActive: interruptRecord,
			forceKill: forceKillRecord,
			onPreempt: (_prev, reason) => {
				if (reason === 'cancelled' || reason === 'interrupted') {
					stream.progress(vscode.l10n.t('Stopping previous response…'));
				}
			},
			graceTimeoutMs: 2500,
			turnTimeoutMs: getConfiguredEngineTurnTimeoutMs(),
			idleStallTimeoutMs: getConfiguredEngineIdleStallTimeoutMs(),
		});
		if (!lease) {
			return {};
		}

		if (deleting.has(record) || findCachedRecord(sessionUri) !== record) {
			turnCoordinator.release(lease);
			throw new Error(vscode.l10n.t('This conversation is being deleted or is no longer available.'));
		}
		const turnCancellation = lease.cts;
		// A user can press Steer while Codex is still preparing the thread. Tie the
		// waiter to this lease so it can never pick up the next turn's ID.
		let ready: ((steer?: Steer) => void) | undefined;
		const steering = record.engine === 'codex' ? new Promise<Steer | undefined>(resolve => { ready = resolve; }) : undefined;
		if (steering) { activeSteers.set(record, steering); }
		let link: vscode.Disposable | undefined;
		externalTurns.delete(record);
		ownedTurns.add(record);
		record.updated = Date.now();
		record.preparingOrSending = true;
		try {
			if (parsedCmd && isContextResetSlashCmd) {
				const handledReset = await handleDirectSlashCommand(parsedCmd, cmdArgText, record, sessionUri, stream, turnCancellation.token, cloudTarget);
				if (handledReset) {
					return {};
				}
			}
			link = token.onCancellationRequested(() => turnCancellation.cancel());
			if (token.isCancellationRequested) {
				turnCancellation.cancel();
				return {};
			}
			updateItem(record);
			const engineType = toEngineType(record.engine);
			const cfg = getSessionConfig(record);
			const caps = getCachedRuntimeCaps(record.engine, record.cwd, cloudTarget?.authority);
			const discoveredCommands = await discoverSlashCommands(engineType, record.cwd, caps.commands, cloudTarget);

			// Ordinary engine sessions receive the user message verbatim.
			let effectiveUserPrompt: string;
			if (parsedCmd) {
				const matchedTemplateCmd = discoveredCommands.find(c => c.name.toLowerCase() === parsedCmd && c.filePath);
				const expandedTemplate = matchedTemplateCmd ? await readSkillOrCommandTemplate(matchedTemplateCmd, cmdArgText) : undefined;
				effectiveUserPrompt = expandedTemplate ?? `/${parsedCmd}${cmdArgText ? ` ${cmdArgText}` : ''}`;
			} else {
				effectiveUserPrompt = request.prompt;
			}

			const { attachments, text: barePromptToSend } = await inputForTurn(record.engine, effectiveUserPrompt, request.references, cloudTarget);

			if (turnCancellation.token.isCancellationRequested) {
				return {};
			}

			let engine: EngineRuntime;
			if (cloudTarget) {
				const remoteInfo = await resolveRemoteEngineInfo(record.engine, cloudTarget);
				syncRecordCwdWithTarget(record, remoteInfo.target);
				if (!remoteInfo.command) {
					stream.markdown(buildMissingRemoteEngineMarkdown(record.engine, remoteInfo.target.alias, available, remoteInfo.probeError));
					promptConfigureCloudHost(
						formatMissingRemoteEngineMessage(record.engine, remoteInfo.target.alias, available, remoteInfo.probeError),
						remoteInfo.target.alias,
						Boolean(remoteInfo.probeError),
					);
					return {};
				}
				engine = runtimeForCloud(record.engine, remoteInfo.target, remoteInfo.command);
			} else {
				if (!await ensureEngineCommand(record.engine)) {
					stream.markdown(buildMissingEngineMarkdown(record.engine, available));
					promptConfigureCliPaths(formatMissingEngineMessage(record.engine, available));
					return {};
				}
				engine = runtime(record.engine);
			}

			const configuredModelForTurn = cfg.model && cfg.model !== 'default' ? cfg.model : caps.defaultModel;
			const configuredEffortForTurn = cfg.thinking && cfg.thinking !== 'default' ? cfg.thinking : undefined;
			let lastReportedModel: string | undefined;
			const reportTurnUsage = (turnUsage: EngineTurnTokenUsage) => {
				lastReportedModel = turnUsage.model?.trim() || lastReportedModel;
				const promptTokens = Math.max(0, turnUsage.inputTokens)
					+ Math.max(0, turnUsage.cacheReadTokens ?? 0)
					+ Math.max(0, turnUsage.cacheWriteTokens ?? 0);
				const completionTokens = Math.max(0, turnUsage.outputTokens);
				if (promptTokens > 0 || completionTokens > 0) {
					try {
						const streamWithUsage = stream as vscode.ChatResponseStream & {
							usage?: (u: { promptTokens: number; completionTokens: number }) => unknown;
						};
						streamWithUsage.usage?.({ promptTokens, completionTokens });
					} catch {
						// Stream usage reporting is best-effort and must never interrupt the turn.
					}
				}
			};

			let rawOutput = '';
			let streamedMarkdown = '';
			const sendOptions = toSendOptions(engineType, cfg, {
				attachments,
				onSteerReady: steer => ready?.(async (message, refs) => {
					const next = await inputForTurn(record.engine, message, refs, cloudTarget);
					// Secretary instructions already belong to the running turn.
					await steer(next.text, next.attachments);
				}),
				onRawOutput: delta => {
					if (streamedMarkdown.length === 0 && rawOutput.length < MAX_LAST_TURN_REPLY_CHARS) {
						rawOutput += delta.slice(0, MAX_LAST_TURN_REPLY_CHARS - rawOutput.length);
					}
				},
				abortSignal: lease.abortSignal,
				timeoutMs: getConfiguredEngineTurnTimeoutMs(),
				onInterimUsage: interimUsage => reportTurnUsage(interimUsage),
				onStreamActivity: () => lease.touchActivity(),
				onSessionProgress: progress => plans.set(lease, { ...plans.get(lease), ...progress }),
				onWorkProgress: () => {
					working.add(lease);
					record.updated = Date.now();
				},
				onWorkPaused: () => working.delete(lease),
				onExternalWaitStart: () => lease.beginExternalWait(),
				onExternalWaitEnd: () => lease.endExternalWait(),
			});


			const prevId = record.id;
			if (engine.prepareSession) {
				await engine.prepareSession(record, sendOptions, turnCancellation.token);
				syncRecordStorageKey(record, prevId);
				await save();
			}
			if (turnCancellation.token.isCancellationRequested) {
				return {};
			}


			let lastCloudRefreshSent = 0;
			const emitThrottledCloudRefresh = () => {
				if (!record.cloudProjectUri) {
					return;
				}
				const now = Date.now();
				if (now - lastCloudRefreshSent >= 4000) {
					lastCloudRefreshSent = now;
					notifyCloudProjectMutated(record.cloudProjectUri);
				}
			};
			const proxyTarget: vscode.ChatResponseStream = Object.create(null);
			const thinkingSegments = createThinkingSegmentTracker();
			const wrappedStream: vscode.ChatResponseStream = new Proxy(proxyTarget, {
				get(_dummy, prop) {
					if (prop === 'markdown') {
						return (value: string | vscode.MarkdownString) => {
							const chunkText = typeof value === 'string' ? value : value.value;
							if (chunkText) {
								if (rawOutput.length > 0) {
									rawOutput = '';
								}
								streamedMarkdown += chunkText;
								lease.touchActivity();
								thinkingSegments.markInterleavedOutput();
							}
							stream.markdown(value);
						};
					}
					if (prop === 'progress') {
						return (value: string) => {
							lease.touchActivity();
							emitThrottledCloudRefresh();
							thinkingSegments.markInterleavedOutput();
							stream.progress(value);
						};
					}
					if (prop === 'push') {
						return (part: vscode.ChatResponsePart) => {
							lease.touchActivity();
							if (!(part instanceof vscode.ChatResponseThinkingProgressPart)) {
								thinkingSegments.markInterleavedOutput();
							}
							stream.push(part);
						};
					}
					if (prop === 'thinkingProgress') {
						const rawThinkingProgress = Reflect.get(stream, 'thinkingProgress', stream) as ((delta: ThinkingProgressDelta) => void) | undefined;
						return (delta: ThinkingProgressDelta) => {
							if (!delta?.text) {
								return;
							}
							lease.touchActivity();
							emitThrottledCloudRefresh();
							const segmentedId = thinkingSegments.nextId(delta.id);
							if (typeof rawThinkingProgress === 'function') {
								rawThinkingProgress.call(stream, { ...delta, id: segmentedId });
							} else {
								stream.push(new vscode.ChatResponseThinkingProgressPart(delta.text, segmentedId, delta.metadata));
							}
						};
					}
					const val = Reflect.get(stream, prop, stream);
					return typeof val === 'function' ? val.bind(stream) : val;
				},
			});

			lastTurnErrors.delete(identity(record));
			const turnStartedAt = Date.now();
			const preSendId = record.id;
			// A failed or cancelled send may have left a partial snapshot behind.
			engine.consumeLastTurnUsage?.(preSendId);
			await engine.send(record, record.secretary === true ? secretaryPrompt(context.extensionPath, barePromptToSend, record.secretaryTemplate) : barePromptToSend, wrappedStream, turnCancellation.token, sendOptions);
			syncRecordStorageKey(record, preSendId);
			record.provisional = false;
			record.unmaterialized = false;

			const completedUsage = resolveCompletedTurnUsage(engine, record.id, barePromptToSend, rawOutput || streamedMarkdown, turnStartedAt);
			reportTurnUsage(completedUsage);
			const trimmedReply = streamedMarkdown.trim();
			if (trimmedReply) {
				const boundedReply = trimmedReply.length > MAX_LAST_TURN_REPLY_CHARS
					? trimmedReply.slice(-MAX_LAST_TURN_REPLY_CHARS)
					: trimmedReply;
				setBoundedMap(lastTurnReplies, identity(record), boundedReply, MAX_LAST_TURN_REPLIES);
			}
			record.updated = Date.now();
			if (record.pendingTitle) {
				try {
					await renameRecord(record, record.pendingTitle, true);
				} catch (error) {
					// The reply succeeded. Keep the pending name for retry without replaying the turn.
					void vscode.window.showWarningMessage(vscode.l10n.t('The reply was saved, but the session name could not be synced: {0}', error instanceof Error ? error.message : String(error)));
				}
			}
			if (record.secretary && record.label === 'Secretary · ' + available.find(item => item.id === record.engine)?.name) {
				record.label = effectiveUserPrompt.split('\n')[0].trim().slice(0, 100) || record.label;
			}
			if (!record.customLabel && record.initialTitle && record.label === record.initialTitle) {
				record.label = effectiveUserPrompt.split('\n')[0].slice(0, 100) || record.label;
			}
			void fetchRuntimeCaps(record.engine, record.cwd, record).then(({ changed }) => {
				if (changed) {
					void notifySessionOptionsUpdated(engineType, sessionUri, true);
					customizationChangedEmitter.fire();
				}
			});
			const resolvedTurnModel = lastReportedModel || configuredModelForTurn;
			return {
				metadata: {
					aexusUsage: {
						...completedUsage,
						...(resolvedTurnModel ? { model: resolvedTurnModel } : {}),
						engineId: `aexus-${record.engine}`,
						...(configuredEffortForTurn ? { reasoningEffort: configuredEffortForTurn } : {}),
					},
				},
			};
		} catch (error) {
			if (token.isCancellationRequested || turnCancellation.token.isCancellationRequested || error instanceof vscode.CancellationError) { return {}; }
			const errText = error instanceof Error ? error.message : String(error);
			setBoundedMap(lastTurnErrors, identity(record), errText);
			throw error;
		} finally {
			ready?.();
			if (steering && activeSteers.get(record) === steering) { activeSteers.delete(record); }
			record.preparingOrSending = false;
			ownedTurns.delete(record);
			lease.markSettling();
			link?.dispose();
			turnCancellation.dispose();
			turnCoordinator.release(lease);
			const finishedCloudAuth = recordCloudAuthority(record);
			if (finishedCloudAuth) {
				const poolKey = `${finishedCloudAuth}::${record.engine}`;
				if (cloudRuntimes.has(poolKey)) {
					touchCloudRuntimeIdle(poolKey, finishedCloudAuth, record.engine);
				}
			}
			if (records.has(key(record.engine, record.id)) || [...records.values()].includes(record)) {
				updateItem(record);
			}
			notifyCloudProjectMutated(record.cloudProjectUri);
			// The workbench already owns this streamed turn. Replaying engine
			// history here appends a second copy under the engine's native IDs.
			await save();
		}
	};

	const registerCustomizationProviderForType = (sessionType: string, label: string, iconId?: string) => {
		const api = vscode.chat as typeof vscode.chat & {
			registerChatSessionCustomizationProvider?: (
				chatSessionType: string,
				metadata: vscode.ChatSessionCustomizationProviderMetadata,
				provider: vscode.ChatSessionCustomizationProvider,
			) => vscode.Disposable;
		};
		if (typeof api.registerChatSessionCustomizationProvider !== 'function') {
			return;
		}
		const mapCustomizationType = (rawType: string): vscode.ChatSessionCustomizationType => {
			switch (rawType) {
				case 'skill': return vscode.ChatSessionCustomizationType.Skill;
				case 'agent': return vscode.ChatSessionCustomizationType.Agent;
				case 'instructions': return vscode.ChatSessionCustomizationType.Instructions;
				case 'hook': return vscode.ChatSessionCustomizationType.Hook;
				case 'plugin': return vscode.ChatSessionCustomizationType.Plugins;
				default: return vscode.ChatSessionCustomizationType.Prompt;
			}
		};
		context.subscriptions.push(api.registerChatSessionCustomizationProvider(
			sessionType,
			{
				label,
				iconId,
				supportedTypes: [
					vscode.ChatSessionCustomizationType.Skill,
					vscode.ChatSessionCustomizationType.Prompt,
					vscode.ChatSessionCustomizationType.Agent,
					vscode.ChatSessionCustomizationType.Instructions,
					vscode.ChatSessionCustomizationType.Hook,
					vscode.ChatSessionCustomizationType.Plugins,
				],
			},
			{
				onDidChange: customizationChangedEmitter.event,
				provideChatSessionCustomizations: async (sessionResource, _token) => {
					const rec = findCachedRecord(sessionResource);
					const shortEng = rec?.engine ?? sessionType.slice('aexus-'.length);
					const effectiveEngineType = toEngineType(shortEng);
					const remoteTarget = rec?.cloudProjectUri ? await ensureRecordCloudReady(rec).catch(() => undefined) : undefined;
					const cwd = rec?.cwd ?? defaultCwd();
					const { caps } = await fetchRuntimeCaps(shortEng, cwd, rec);
					const files = await discoverCustomizationFiles(effectiveEngineType, cwd, caps.commands, remoteTarget);
					return files.map((entry): vscode.ChatSessionCustomizationItem => ({
						uri: entry.uriPath.startsWith('agent-builtin://') ? vscode.Uri.parse(entry.uriPath) : vscode.Uri.file(entry.uriPath),
						type: mapCustomizationType(entry.type),
						name: entry.name,
						description: entry.description,
						source: entry.source,
						userInvocable: entry.userInvocable ?? (entry.type === 'skill' || entry.type === 'prompt'),
					}));
				},
			},
		));
	};


	for (const definition of available) {
		const participantId = definition.type;
		const optEmitter = new vscode.EventEmitter<vscode.ChatSessionOptionChangeEvent>();
		const providerOptEmitter = new vscode.EventEmitter<void>();
		optionChangeEmitters.set(participantId, optEmitter);
		providerOptionsChangeEmitters.set(participantId, providerOptEmitter);
		context.subscriptions.push(optEmitter, providerOptEmitter);

		const participant = vscode.chat.createChatParticipant(participantId, async (request, chatContext, stream, token) => {
			if (!chatContext.chatSessionContext) { throw new Error(vscode.l10n.t('Open an engine conversation first.')); }
			const uri = chatContext.chatSessionContext.chatSessionItem.resource;
			return send(await getRecord(uri, token, definition.type), uri, request, stream, token);
		});
		participant.iconPath = definition.svgIcon
			? {
				light: vscode.Uri.joinPath(context.extensionUri, `resources/${definition.svgIcon}-light.svg`),
				dark: vscode.Uri.joinPath(context.extensionUri, `resources/${definition.svgIcon}-dark.svg`),
			}
			: new vscode.ThemeIcon(definition.themeIcon!);
		const controller = vscode.chat.createChatSessionItemController(definition.type, async () => refresh(definition.id));
		controllers.set(definition.id, controller);
		controller.getChatSessionInputState = async sessionResource => {
			const rec = sessionResource ? findCachedRecord(sessionResource) : undefined;
			const cwd = rec?.cwd ?? lastActiveCwdByType.get(definition.type) ?? defaultCwd();
			scheduleRuntimeCapsRefresh(definition.id, cwd, rec, definition.type, sessionResource, false);
			const groups = await computeOptionGroupsForResource(definition.type, sessionResource, true);
			return trackInputState(definition.type, controller, groups);
		};
		registerCustomizationProviderForType(definition.type, definition.name, definition.themeIcon);

		context.subscriptions.push(participant, controller, vscode.chat.registerChatSessionContentProvider(definition.type, {
			onDidChangeChatSessionOptions: optEmitter.event,
			onDidChangeChatSessionProviderOptions: providerOptEmitter.event,
			provideChatSessionProviderOptions: async () => {
				const cwd = lastActiveCwdByType.get(definition.type) ?? defaultCwd();
				const local = projectSessions(definition.id).filter(record => !record.cloudProjectUri);
				const sampleRec = local.find(r => !r.unmaterialized && !r.provisional) ?? local[0];
				scheduleRuntimeCapsRefresh(definition.id, cwd, sampleRec, definition.type);
				const groups = await computeOptionGroupsForResource(definition.type);
				return {
					optionGroups: groups,
					newSessionOptions: toSessionOptionsRecord(groups),
				};
			},
			provideHandleOptionsChange: (uri, updates) =>
				applyOptionUpdates(definition.type, uri, updates, true),
			provideChatSessionContent: async (uri, token) => {
				const record = await getRecord(uri, token, definition.type);
				if (record.cloudProjectUri) {
					await ensureRecordCloudReady(record).catch(() => undefined);
				} else if (isProjectSession(record)) {
					lastActiveCwdByType.set(definition.type, record.cwd);
				}
				const resolved = await tryRuntimeForRecord(record);
				const transcript: OpenHistory = {};
				const turns = resolved
					? await resolved.engine.history(record, token, transcript).catch(() => [] as HistoryEntry[])
					: [];
				scheduleRuntimeCapsRefresh(record.engine, record.cwd, record, definition.type, uri, false);
				const groups = await computeOptionGroupsForResource(definition.type, uri, true);
				const openId = identity(record);
				const prevOpened = opened.get(openId);
				if (prevOpened) {
					prevOpened.cancellation.cancel();
					prevOpened.cancellation.dispose();
					prevOpened.changed.dispose();
				}
				const entry = { record, transcript, changed: new vscode.EventEmitter<vscode.ChatSession['history']>(), cancellation: new vscode.CancellationTokenSource() };
				opened.set(openId, entry);

				const historyItems = history(turns, participantId, record);

				const providedSession: vscode.ChatSession & { readonly interruptActiveResponse?: () => Promise<void> } = {
					title: record.label,
					options: toSessionOptionsRecord(groups),
					history: historyItems,
					onDidChangeHistory: entry.changed.event,
					requestHandler: record.readOnly ? undefined : (request, _chatContext, stream, reqToken) => send(record, uri, request, stream, reqToken),
					dispose: () => {
						entry.cancellation.cancel();
						entry.cancellation.dispose();
						entry.changed.dispose();
						if (opened.get(identity(record)) === entry) { opened.delete(identity(record)); }
					},
				};
				return providedSession;
			},
		}, participant, { supportsInterruptions: true }));
		refresh(definition.id);
	}

	// Antigravity runtime capabilities refresh lazily on first session open or input-state query
	// so extension host activation never cold-boots an `agy acp` child process.

	context.subscriptions.push(vscode.commands.registerCommand('aexus.agents.selectCustomModel', async (firstArg?: unknown, secondArg?: unknown) => {
		const sessionUri = firstArg instanceof vscode.Uri
			? firstArg
			: (firstArg && typeof firstArg === 'object' && Object.hasOwn(firstArg, 'sessionResource') && (firstArg as { sessionResource?: unknown }).sessionResource instanceof vscode.Uri
				? (firstArg as { sessionResource: vscode.Uri }).sessionResource
				: undefined);
		const fallbackType = typeof firstArg === 'string' ? firstArg : typeof secondArg === 'string' ? secondArg : 'aexus-claude';
		if (!sessionUri) {
			return;
		}
		const sessionType = toEngineType(sessionUri.scheme || fallbackType);
		const rec = findCachedRecord(sessionUri);
		const currentCfg = rec ? getSessionConfig(rec) : undefined;
		const entered = await vscode.window.showInputBox({
			title: vscode.l10n.t('Enter Custom Model ID'),
			prompt: vscode.l10n.t('Enter the exact model identifier supported by the active Coding Agent engine (leave "default" to use engine default)'),
			value: currentCfg?.model && currentCfg.model !== 'default' ? currentCfg.model : '',
			placeHolder: vscode.l10n.t('e.g. sonnet, gpt-5, deepseek-reasoner'),
			ignoreFocusOut: true,
		});
		if (entered === undefined) {
			return;
		}
		const normalized = entered.trim() || 'default';
		await applyOptionUpdates(sessionType, sessionUri, [{ optionId: 'model', value: normalized }]);
	}));

	const purgeRecordEntry = (record: RecordEntry, mapKey?: string): boolean => {
		const resolvedKey = mapKey ?? [...records].find(([, value]) => value === record)?.[0];
		const id = identity(record);
		opened.get(id)?.cancellation.cancel();
		opened.delete(id);
		lastTurnReplies.delete(id);
		lastTurnErrors.delete(id);
		lastNotifiedOptionsSig.delete(resource(record).toString());
		if (resolvedKey !== undefined) {
			records.delete(resolvedKey);
		}
		controllers.get(record.engine)?.items.delete(resource(record));
		return resolvedKey !== undefined;
	};

	const deleteRecord = async (record: RecordEntry, token: vscode.CancellationToken): Promise<void> => {
		const entry = [...records].find(([, value]) => value === record);
		if (!entry) { throw new Error(vscode.l10n.t('This engine conversation is no longer available.')); }
		if (activityFor(record) || titleWrites.has(record) || deleting.has(record)) {
			throw new Error(vscode.l10n.t('Wait for the current operation to finish before deleting this conversation.'));
		}
		deleting.add(record);
		try {
			const hasLocalCli = Boolean(available.find(item => item.id === record.engine)?.command);
			if (!(record.unmaterialized && record.provisional && !record.file) && (record.cloudProjectUri || hasLocalCli)) {
				let engineRuntime: EngineRuntime;
				if (record.cloudProjectUri && ['claude', 'pi', 'dsh', 'antigravity'].includes(record.engine)) {
					// File-based remote deleters only need the SSH target, not a full CLI binary probe.
					const target = await ensureRecordCloudReady(record);
					if (!target) {
						throw new Error(vscode.l10n.t('Invalid Cloud Project URI for this conversation.'));
					}
					const cachedPool = cloudRuntimes.get(`${target.authority}::${record.engine}`);
					engineRuntime = cachedPool?.runtime ?? runtimeForCloud(record.engine, target, record.engine);
				} else {
					const resolved = await runtimeForRecord(record);
					engineRuntime = resolved.engine;
				}
				await engineRuntime.delete(record, token);
			}
			// A parent link can point at a separate native conversation. Only forget this exact record.
			purgeRecordEntry(record, entry[0]);
		} finally {
			deleting.delete(record);
		}
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('aexus.agentEngines.listConfiguredModels', async (rawProject?: vscode.Uri | string): Promise<Record<string, readonly { readonly id: string; readonly label: string }[]>> => {
			const out: Record<string, readonly { readonly id: string; readonly label: string }[]> = {};
			const parsedProject = parseOptionalUri(rawProject);
			let remoteTarget = isCloudUri(parsedProject)
				? await resolveCloudHostTarget(parsedProject.authority).catch(() => undefined)
				: undefined;
			if (remoteTarget && !remoteTarget.remoteHome) {
				const probed = await probeRemoteEngines(remoteTarget).catch(() => undefined);
				if (probed?.target) {
					remoteTarget = probed.target;
				}
			}
			const cwd = isCloudUri(parsedProject) && remoteTarget
				? toRemoteNativePath(parsedProject.path || '/', remoteTarget.os, remoteTarget.remoteHome)
				: (parsedProject?.scheme === 'file' ? parsedProject.fsPath : defaultCwd());
			const aliasKeysByType: Record<EngineId, string[]> = {
				'aexus-claude': ['claude', 'claude-code', 'aexus-claude'],
				'aexus-codex': ['codex', 'aexus-codex'],
				'aexus-kilo': ['kilo', 'aexus-kilo'],
				'aexus-opencode': ['opencode', 'aexus-opencode'],
				'aexus-dsh': ['dsh', 'aexus-dsh'],
				'aexus-antigravity': ['antigravity', 'aexus-antigravity'],
				'aexus-cline': ['cline', 'aexus-cline'],
				'aexus-pi': ['pi', 'aexus-pi'],
			};
			let nextDefIndex = 0;
			const workerCount = Math.min(2, definitions.length);
			await Promise.all(Array.from({ length: workerCount }, async () => {
				while (nextDefIndex < definitions.length) {
					const def = definitions[nextDefIndex++];
					try {
						let caps = getCachedRuntimeCaps(def.id, cwd, remoteTarget?.authority);
						// A persisted wildcard is a startup hint. Probe this project on first use.
						if (!caps.models?.length || !runtimeCapsCache.has(capsKeyFor(def.id, cwd, remoteTarget?.authority))) {
							const fetched = await fetchRuntimeCaps(def.id, cwd, undefined, remoteTarget);
							caps = fetched.caps;
						}
						const items = (await discoverEngineModels(def.type, cwd, caps.models, caps.defaultModel, [], remoteTarget))
							.filter(m => m.id !== 'default')
							.map(m => ({ id: m.id, label: m.name !== m.id ? `${m.name} (${m.id})` : m.id }));
						if (items.length > 0) {
							for (const aliasKey of aliasKeysByType[def.type]) {
								out[aliasKey] = items;
							}
						}
					} catch { /* Non-fatal single-engine model discovery failure */ }
				}
			}));
			return out;
		}),
		vscode.commands.registerCommand('aexus.agentEngines.refreshCliPaths', async () => {
			warmedRemoteCapsConfigExpiresAt.clear();
			remoteOptionsLastProbedAt.clear();
			clearCloudTransportCaches();
			disposeCloudRuntimesForAuthority();
			clearCloudCapsCache();
			await refreshAvailableEngines();
			return { ok: true };
		}),
		vscode.commands.registerCommand('aexus.agentEngines.invalidateCloudHost', async (rawAuthority?: string, rawNewAlias?: string) => {
			const authority = typeof rawAuthority === 'string' && rawAuthority.trim() ? rawAuthority.trim() : undefined;
			const newAlias = typeof rawNewAlias === 'string' && rawNewAlias.trim() ? rawNewAlias.trim() : undefined;
			warmedRemoteCapsConfigExpiresAt.clear();
			remoteOptionsLastProbedAt.clear();
			clearCloudTransportCaches(authority);
			if (newAlias) {
				clearCloudTransportCaches(newAlias);
			}
			disposeCloudRuntimesForAuthority(authority);
			clearCloudCapsCache(authority);
			if (authority && newAlias && normalizeCloudAuthority(authority) !== normalizeCloudAuthority(newAlias)) {
				const oldNorm = normalizeCloudAuthority(authority);
				const affectedEngines = new Set<string>();
				for (const record of records.values()) {
					if (!record.cloudProjectUri) {
						continue;
					}
					const parsed = parseCloudProjectUri(record.cloudProjectUri);
					if (parsed && normalizeCloudAuthority(parsed.authority) === oldNorm) {
						const parsedVs = vscode.Uri.parse(record.cloudProjectUri);
						record.cloudProjectUri = normalizeCloudProjectUriString(parsedVs.with({ authority: newAlias }));
						affectedEngines.add(record.engine);
					}
				}
				if (affectedEngines.size > 0) {
					await save();
					for (const eng of affectedEngines) {
						refresh(eng);
					}
				}
			}
		}),
		vscode.commands.registerCommand('aexus.agentEngines.list', async (rawProject?: vscode.Uri | string, options?: { readonly forceRefresh?: boolean }) => {
			const projectUri = parseOptionalUri(rawProject);
			if (isCloudUri(projectUri)) {
				const target = await resolveCloudHostTarget(projectUri.authority, Boolean(options?.forceRefresh));
				const probe = await probeRemoteEngines(target, Boolean(options?.forceRefresh));
				return available.map(definition => ({
					id: definition.type,
					name: definition.name,
					available: Boolean(probe.ok && probe.executables[definition.id]),
					remoteHost: probe.target.alias,
					remoteOs: probe.os,
					...(probe.ok ? {} : { error: probe.error }),
				}));
			}
			if (options?.forceRefresh || available.some(entry => !entry.command)) {
				await refreshAvailableEngines();
			}
			return available.map(definition => ({ id: definition.type, name: definition.name, available: !!definition.command }));
		}),
		vscode.commands.registerCommand('aexus.agentEngines.catalog', async () => {
			if (Date.now() - lastLiveProbe >= 1000) { await refreshLiveSessions(); }
			return [...records.values()].filter(catalogVisible).map(describeActivity);
		}),
		vscode.commands.registerCommand('aexus.agentEngines.secretaries', (view?: RecordEntry['secretaryView'] | null) =>
			secretaryRecords(view)
				.sort((a, b) => b.updated - a.updated)
				.map(record => ({ ...describeActivity(record), current: !record.archivedSecretary }))),
		vscode.commands.registerCommand('aexus.agentEngines.secretary', async (engineId: string, fresh = false, resume?: string, view?: RecordEntry['secretaryView'] | null) => {
			const definition = available.find(entry => entry.type === engineId);
			if (!definition || !await ensureEngineCommand(definition.id)) { throw Error('Engine unavailable: ' + engineId); }
			const conversations = secretaryRecords(view).filter(r => r.engine === definition.id);
			const previous = conversations.find(r => !r.archivedSecretary);
			if (resume) {
				const selected = conversations.find(r => resource(r).toString() === resume);
				if (!selected) { throw Error('Secretary conversation unavailable'); }
				if (previous !== selected) {
					if (previous) { previous.archivedSecretary = true; }
					selected.archivedSecretary = false;
					await save();
				}
				return describe(selected);
			}
			if (previous && fresh && isRecordTurnActive(previous)) { throw Error('Wait for the secretary to finish or stop it first'); }
			if (previous && !fresh) { return describe(previous); }
			await fs.mkdir(secretaryCwd, { recursive: true });
			const native = await runtime(definition.id).create(secretaryCwd);
			const record: RecordEntry = { ...native, engine: definition.id, resourceId: native.id, secretary: true, secretaryView: view ?? undefined,
				secretaryTemplate: context.globalState.get<string>(secretaryTemplateKey),
				label: 'Secretary · ' + definition.name, customLabel: true, sessionConfig: {} };
			if (previous) { previous.archivedSecretary = true; }
			records.set(key(record.engine, native.id), record);
			await save();
			refresh(record.engine);
			return describe(record);
		}),
		vscode.commands.registerCommand('aexus.agentEngines.create', async (engineId: string, project: vscode.Uri) => {
			const definition = available.find(entry => entry.type === engineId);
			if (!definition) {
				throw new Error(vscode.l10n.t('Unknown agent engine: {0}', engineId));
			}
			const engine = definition.id;
			if (isCloudUri(project)) {
				const target = await resolveCloudHostTarget(project.authority);
				const info = await resolveRemoteEngineInfo(engine, target);
				if (!info.command) {
					const msg = formatMissingRemoteEngineMessage(engine, info.target.alias, available, info.probeError);
					promptConfigureCloudHost(msg, info.target.alias, Boolean(info.probeError));
					throw new Error(msg);
				}
				const remoteCwd = toRemoteNativePath(project.path || '/', info.target.os, info.target.remoteHome);
				const cloudProjectUri = normalizeCloudProjectUriString(project);
				const eng = runtimeForCloud(engine, info.target, info.command);
				const native = await eng.create(remoteCwd);
				const record: RecordEntry = {
					...native,
					engine,
					initialTitle: native.label,
					resourceId: native.id,
					sessionConfig: {},
					cloudProjectUri,
				};
				records.set(key(engine, native.id), record);
				await save();
				refresh(engine);
				return describe(record);
			}
			await ensureEngineCommand(engine);
			const native = await runtime(engine).create(project.fsPath);
			const record: RecordEntry = {
				...native,
				engine,
				initialTitle: native.label,
				resourceId: native.id,
				sessionConfig: {},
			};
			// Engines can resolve workspace symlinks (e.g. /tmp to /private/tmp on macOS).
			if (project.scheme === 'file') {
				const realProject = await fs.realpath(project.fsPath).catch(() => undefined);
				if (realProject && native.cwd !== project.fsPath) {
					const realNative = await fs.realpath(native.cwd).catch(() => undefined);
					if (realNative === realProject) {
						record.cwd = project.fsPath;
						record.attachedProjectUri = project.toString();
					}
				} else if (realProject && realProject !== project.fsPath) {
					record.attachedProjectUri = project.toString();
				}
			}
			records.set(key(engine, native.id), record);
			await save();
			refresh(engine);
			return describe(record);
		}),
		vscode.commands.registerCommand('aexus.agentEngines.attach', async (engineId: string, nativeId: string, rawProject?: vscode.Uri | string, options?: { readonly bindProject?: boolean; readonly includeSubagents?: boolean }) => {
			const query = nativeId.trim();
			const project = parseOptionalUri(rawProject);
			const engine = ENGINE_ALIASES[engineId.toLowerCase()] ?? engineId;
			const attach = async (record: RecordEntry) => {
				record.preserveSessionId = true;
				if (options?.includeSubagents) {
					record.attachedSidebar = true;
					record.readOnly = false;
					delete record.parentId;
				}
				if (project) { record.attachedProjectUri = project.toString(); }
				record.provisional ??= false;
				await save();
				refresh(engine);
				return describe(record);
			};
			if (rawProject && (!project || (project.scheme !== 'file' && !isCloudUri(project)))) {
				throw new Error(vscode.l10n.t('Invalid project URI.'));
			}
			if (project && query) {
				const cts = new vscode.CancellationTokenSource();
				try {
					const remote = isCloudUri(project) ? await resolveRemoteEngineInfo(engine, await resolveCloudHostTarget(project.authority)) : undefined;
					const target = remote?.target;
					const cwd = target ? toRemoteNativePath(project.path || '/', target.os, target.remoteHome) : project.fsPath;
					const command = remote ? remote.command : await ensureEngineCommand(engine);
					if (command) {
						const provider = target ? runtimeForCloud(engine, target, command) : runtime(engine);
						const session = await findSessionById(provider, query, cts.token, options?.bindProject ? undefined : cwd);
						if (session) {
							const existing = [...records.values()].find(r => r.engine === engine && r.id === query && recordCloudAuthority(r) === target?.authority);
							if (existing?.secretary || (!options?.includeSubagents && (session.parentId || session.readOnly))
								|| (!options?.bindProject && (!isProjectSession({ ...session, engine }) || !await belongsToProject(session.cwd, cwd, cts.token, target)))) {
								throw new Error(vscode.l10n.t('Conversation {0} was not found in this project.', query));
							}
							if (options?.bindProject) { session.attachedProjectUri = project.toString(); }
							const record = target ? acceptCloud(engine, session, target) : accept(engine, session);
							record.provisional = false;
							record.unmaterialized = false;
							return attach(record);
						}
					}
				} finally { cts.dispose(); }
			}
			// Preserve draft resource IDs, unambiguous prefixes and title aliases.
			const sessions = options?.bindProject || options?.includeSubagents
				? [...records.values()].filter(r => r.engine === engine && (!r.parentId || options.includeSubagents)).map(describe)
				: await vscode.commands.executeCommand<ReturnType<typeof describe>[]>('aexus.agentEngines.sessions', engineId, rawProject);
			const candidates = (sessions ?? []).filter(entry => !entry.secretary && (!entry.parentResource || options?.includeSubagents));
			const exact = candidates.find(entry => entry.nativeId === query || entry.resource.path.slice(1) === query);
			const matches = exact ? [exact] : candidates.filter(entry => query && (entry.nativeId.toLowerCase().startsWith(query.toLowerCase()) || entry.label.trim().toLowerCase() === query.toLowerCase()));
			if (matches.length !== 1) {
				throw new Error(matches.length
					? vscode.l10n.t('Several conversations match. Enter the full native session ID.')
					: vscode.l10n.t('Conversation {0} was not found in this project.', query));
			}
			const record = findCachedRecord(matches[0].resource);
			if (!record) { throw new Error(vscode.l10n.t('This engine conversation is no longer available.')); }
			return attach(record);
		}),
		vscode.commands.registerCommand('aexus.agentEngines.sessions', async (engineId: string, rawProject?: vscode.Uri | string) => {
			const project = parseOptionalUri(rawProject);
			const engine = engineId.startsWith('aexus-') ? engineId.slice('aexus-'.length) : (ENGINE_ALIASES[engineId.toLowerCase()] ?? engineId);
			const token = new vscode.CancellationTokenSource();
			try {
				if (isCloudUri(project)) {
					const target = await resolveCloudHostTarget(project.authority);
					const info = await resolveRemoteEngineInfo(engine, target);
					const effectiveTarget = info.target;
					const requestedCloud = normalizeCloudProjectUriString(project);
					const requestedRemoteCwd = toRemoteNativePath(project.path || '/', effectiveTarget.os, effectiveTarget.remoteHome);
					const requestedNorm = normalizeRemoteCwdForCompare(requestedRemoteCwd, effectiveTarget.os);
					const resolvedRealCwd = await resolveRemoteRealpath(effectiveTarget, requestedRemoteCwd, token.token).catch(() => undefined);
					const acceptedNormCwds = new Set<string>([requestedNorm]);
					if (resolvedRealCwd) {
						acceptedNormCwds.add(normalizeRemoteCwdForCompare(resolvedRealCwd, effectiveTarget.os));
					}
					if (info.command) {
						const remoteSessions = await runtimeForCloud(engine, effectiveTarget, info.command).list(token.token, requestedRemoteCwd).catch(() => [] as NativeSession[]);
						let mutated = false;
						for (const s of remoteSessions) {
							const normalizedCwd = s.cwd ? normalizeRemoteCwdForCompare(s.cwd, effectiveTarget.os) : '';
							const belongsToRequested = acceptedNormCwds.has(normalizedCwd);
							const cloudKey = `cloud:${effectiveTarget.authority}:${key(engine, s.id)}`;
							const prev = records.get(cloudKey) ?? records.get(key(engine, s.id));
							const prevLabel = prev?.label;
							const prevUpdated = prev?.updated;
							const prevFile = prev?.file;
							const accepted = acceptCloud(
								engine,
								belongsToRequested ? { ...s, cwd: requestedRemoteCwd } : s,
								effectiveTarget,
								belongsToRequested ? requestedCloud : undefined,
							);
							if (belongsToRequested && accepted.cloudProjectUri !== requestedCloud) {
								accepted.cloudProjectUri = requestedCloud;
								mutated = true;
							}
							if (!prev || prevLabel !== accepted.label || prevUpdated !== accepted.updated || prevFile !== accepted.file) {
								mutated = true;
							}
						}
						if (mutated) {
							await save();
							refresh(engine);
						}
					}
					const result = [];
					const matching = projectSessions(engine)
						.filter(record => catalogVisible(record) && sidebarHost(record) === effectiveTarget.authority)
						.sort((a, b) => b.updated - a.updated);
					for (const record of matching) {
						const recCloudNorm = normalizeCloudProjectUriString(recordProjectUri(record));
						const recCwdNorm = record.cwd ? normalizeRemoteCwdForCompare(record.cwd, effectiveTarget.os) : undefined;
						if (recCloudNorm === requestedCloud || (!record.attachedProjectUri && recCwdNorm && acceptedNormCwds.has(recCwdNorm))) {
							result.push(describe(record));
						}
					}
					return result;
				}
				const pending = list(engine, token.token, project?.scheme === 'file' ? project.fsPath : undefined);
				const fresh = await withCleanTimeout(pending, 15000, undefined);
				if (!fresh) { token.cancel(); }
				const sessions = fresh ?? projectSessions(engine);
				const realpathCache = new Map<string, Promise<string>>();
				const canonical = (cwd: string) => {
					const trimmed = cwd.trim();
					if (!trimmed) {
						return Promise.resolve('');
					}
					let cached = realpathCache.get(trimmed);
					if (!cached) {
						cached = fs.realpath(trimmed)
							.catch(() => path.resolve(trimmed))
							.then(resolved => {
								const noTrailing = resolved.replace(/[\\/]+$/, '') || resolved;
								return localPathKey(noTrailing);
							});
						realpathCache.set(trimmed, cached);
					}
					return cached;
				};
				const requestedCwd = project ? await canonical(project.fsPath) : undefined;
				const result = [];
				for (const record of sessions) {
					if (!catalogVisible(record)) { continue; }
					if (!project) {
						result.push(describe(record));
						continue;
					}
					const uri = recordProjectUri(record);
					if (uri.scheme === 'file' && requestedCwd && requestedCwd === await canonical(uri.fsPath)) {
						result.push({ ...describe(record), projectUri: project });
					}
				}
				return result;
			} finally {
				token.dispose();
			}
		}),
		vscode.commands.registerCommand('aexus.agentEngines.piSessionFile', async (id: string) => {
			const record = findLocalRecord('pi', id);
			if (record?.file) { return record.file; }
			const token = new vscode.CancellationTokenSource();
			try {
				return (await findSessionById(runtime('pi'), id, token.token))?.file;
			} finally { token.dispose(); }
		}),
		vscode.commands.registerCommand('_aexus.isPersistentCodexDaemonActive', async () => {
			const sock = process.env.AEXUS_CODEX_DAEMON_SOCK?.trim();
			if (!sock) { return false; }
			try {
				const st = await fs.stat(sock);
				if (!st.isSocket()) { return false; }
				let pid = Number(process.env.AEXUS_CODEX_DAEMON_PID || 0);
				if (!Number.isInteger(pid) || pid <= 1) {
					const meta = JSON.parse(await fs.readFile(path.join(path.dirname(sock), 'daemon.json'), 'utf8')) as { pid?: unknown };
					pid = typeof meta?.pid === 'number' ? meta.pid : 0;
				}
				if (!Number.isInteger(pid) || pid <= 1) { return false; }
				try {
					process.kill(pid, 0);
					return true;
				} catch (err) {
					return (err as NodeJS.ErrnoException)?.code === 'EPERM';
				}
			} catch {
				return false;
			}
		}),
		(() => {
			const prepareCodexImages = createCodexImagePreparer();
			context.subscriptions.push({ dispose: () => prepareCodexImages.clear() });
			return vscode.commands.registerCommand('aexus.agentEngines.prepareCodexImages', async (threadId: string) => {
				const record = findLocalRecord('codex', threadId);
				if (!record?.file || record.cloudProjectUri || !record.file.endsWith('.jsonl')) { return 0; }
				return prepareCodexImages(record.file);
			});
		})(),
		vscode.commands.registerCommand('aexus.agentEngines.codexQueue', async (uri: vscode.Uri, message?: string) => {
			// A custom editor carries a native ID. The catalogue can instead
			// have a stable local alias or a cloud-qualified resource.
			if (uri.scheme === 'openai-codex' && uri.authority === 'route' && /^\/local\/[^/]+$/.test(uri.path)) {
				await ensureEngineCommand('codex');
				const engine = runtime('codex');
				if (engine.threadQueue) { return engine.threadQueue(uri.path.slice('/local/'.length), message); }
			}
			const record = findCachedRecord(uri);
			if (record?.engine !== 'codex' || record.unmaterialized) { throw new Error(vscode.l10n.t('Open an existing Codex conversation first.')); }
			const { engine } = await runtimeForRecord(record);
			if (!engine.threadQueue) { throw new Error(vscode.l10n.t('Codex queue is unavailable.')); }
			return engine.threadQueue(record.id, message);
		}),
		vscode.commands.registerCommand('aexus.agentEngines.sessionProgress', async (uri: vscode.Uri) => {
			const record = findCachedRecord(uri);
			if (!record) { return; }
			const id = identity(record);
			// Visible chat surfaces share the index already sampled by the ADE list.
			if (!record.secretary && !isRecordTurnActive(record) && !record.cloudProjectUri && Date.now() - lastLiveProbe >= 1500) {
				await refreshLiveSessions();
			}
			const entry = opened.get(id);
			const live = externalTurns.get(record);
			const lease = turnCoordinator.get(id);
			const read = entry?.transcript.readChanges;
			if (entry && read && (lease || live || entry.external)) {
				entry.external = !!live;
				entry.reading ??= read().then(turns => {
					// Local sends have their own stream. Refresh only externally
					// appended messages, including the final one at completion.
					if (turns && !lease && opened.get(id) === entry && !isRecordBusy(record)) {
						entry.changed.fire(history(turns, uri.scheme, record));
					}
				}).finally(() => { entry.reading = undefined; });
				await entry.reading;
			}
			if (!lease && !live) { return; }
			const progress = entry?.transcript.progress;
			const native = !lease || (progress?.startedAt ?? 0) >= lease.startedAt - 1000 ? progress : undefined;
			const current = lease ? plans.get(lease) : live?.progress;
			const state = { ...native, ...current };
			// A start time alone is not a plan. External turns use the same
			// content rule as turns started from the composer.
			if (!state.steps?.length && !state.focus && !state.goal) { return; }
			return { ...state, activity: activityFor(record), startedAt: state.startedAt ?? lease?.startedAt };
		}),
		vscode.commands.registerCommand('_aexus.antigravityTurn', antigravityTurn),
		vscode.commands.registerCommand('_aexus.hibernateSession', (rawArg?: { readonly resource?: string | vscode.Uri } | vscode.Uri | string): boolean => {
			const rawResource = rawArg instanceof vscode.Uri || typeof rawArg === 'string'
				? rawArg
				: (rawArg && typeof rawArg === 'object' ? rawArg.resource : undefined);
			const uri = parseOptionalUri(rawResource);
			if (!uri) {
				return false;
			}
			const record = findCachedRecord(uri);
			if (!record) {
				return false;
			}
			const id = identity(record);
			if (turnCoordinator.isBusy(id) || ownedTurns.has(record) || record.preparingOrSending || titleWrites.has(record) || deleting.has(record)) {
				return false;
			}
			const openedEntry = opened.get(id);
			if (openedEntry) {
				openedEntry.cancellation.cancel();
				openedEntry.cancellation.dispose();
				openedEntry.changed.dispose();
				opened.delete(id);
			}
			lastTurnReplies.delete(id);
			lastTurnErrors.delete(id);
			lastNotifiedOptionsSig.delete(resource(record).toString());
			const cloudAuth = recordCloudAuthority(record);
			if (cloudAuth) {
				evictRemoteTranscriptForSession(cloudAuth, record.id);
				if (record.file && !record.file.includes(record.id)) {
					evictRemoteTranscriptForSession(cloudAuth, record.file);
				}
				if (record.engine === 'claude') {
					evictClaudeRemoteHistoryCache(cloudAuth, record.id);
				}
				const poolKey = `${cloudAuth}::${record.engine}`;
				const cloudPool = cloudRuntimes.get(poolKey);
				cloudPool?.runtime.hibernateSession?.(record.id);
				if (cloudPool) {
					touchCloudRuntimeIdle(poolKey, cloudAuth, record.engine);
				}
			} else {
				runtimes.get(record.engine)?.hibernateSession?.(record.id);
			}
			return true;
		}),
		vscode.commands.registerCommand('aexus.agentEngines.liveStatus', async () => {
			await refreshLiveSessions();
			const runningSessions: ReturnType<typeof describeActivity>[] = [];
			const waitingSessions: ReturnType<typeof describeActivity>[] = [];
			// Poll only current turn owners. The durable catalogue can contain
			// thousands of inactive sessions and is refreshed separately.
			const openedResources = [...opened.values()].filter(({ record }) => isProjectSession(record)).map(({ record }) => resource(record).toString());
			for (const record of new Set([...ownedTurns, ...externalTurns.keys()])) {
				if (!isProjectSession(record)) { continue; }
				const activity = activityFor(record);
				if (activity) {
					(activity === 'running' ? runningSessions : waitingSessions).push(describeActivity(record));
				}
			}
			return {
				runningResources: runningSessions.map(s => s.resource.toString()), runningSessions,
				waitingResources: waitingSessions.map(s => s.resource.toString()), waitingSessions,
				openedResources, recentUpdates: Object.fromEntries(recentUpdates),
			};
		}),
		vscode.commands.registerCommand('aexus.agentEngines.fastLocalScan', async (opts?: { readonly maxPerEngine?: number; readonly timeoutMs?: number }) => {
			const rawMax = typeof opts?.maxPerEngine === 'number' && Number.isFinite(opts.maxPerEngine) ? opts.maxPerEngine : 60;
			const rawTimeout = typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000;
			const maxPerEngine = Math.max(10, Math.min(200, Math.floor(rawMax)));
			const timeoutMs = Math.max(1500, Math.min(12000, Math.floor(rawTimeout)));
			const installed = available.filter(entry => Boolean(entry.command));
			let mutated = false;

			await Promise.allSettled(installed.map(async entry => {
				const token = new vscode.CancellationTokenSource();
				const cancelTimer = setTimeout(() => token.cancel(), timeoutMs);
				try {
					const found = await withCleanTimeout(
						runtime(entry.id).list(token.token).catch(() => [] as NativeSession[]),
						timeoutMs,
						[] as NativeSession[],
					);
					for (const s of found) {
						const prev = records.get(key(entry.id, s.id));
						const prevLabel = prev?.label;
						const prevUpdated = prev?.updated;
						const prevFile = prev?.file;
						const accepted = accept(entry.id, s);
						if (!prev || prevLabel !== accepted.label || prevUpdated !== accepted.updated || prevFile !== accepted.file) {
							mutated = true;
						}
					}
				} catch {
					// Ignore single-engine failure so other engines remain fast
				} finally {
					clearTimeout(cancelTimer);
					token.cancel();
					token.dispose();
				}
			}));

			if (mutated) {
				await save();
			}

			return projectTopSessionsByEngine(
				records.values(),
				rec => catalogVisible(rec) && recordProjectUri(rec).scheme === 'file',
				rec => !!activityFor(rec) || opened.has(identity(rec)),
				maxPerEngine,
				describe,
			);
		}),
		vscode.commands.registerCommand('aexus.agentEngines.fastScanHost', async (rawHostAuthority: string, opts?: { readonly maxPerEngine?: number; readonly timeoutMs?: number; readonly forceProbe?: boolean }) => {
			const rawMax = typeof opts?.maxPerEngine === 'number' && Number.isFinite(opts.maxPerEngine) ? opts.maxPerEngine : 50;
			const rawTimeout = typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 6000;
			const maxPerEngine = Math.max(10, Math.min(120, Math.floor(rawMax)));
			const timeoutMs = Math.max(2500, Math.min(12000, Math.floor(rawTimeout)));
			try {
				const target = await resolveCloudHostTarget(rawHostAuthority, Boolean(opts?.forceProbe));
				const scanResult = await scanRemoteHostSessionsFast(target, { maxPerEngine, timeoutMs });
				if (scanResult.ok && scanResult.items.length > 0) {
					let mutated = false;
					for (const item of scanResult.items) {
						const eng = ENGINE_ALIASES[item.engine] ?? item.engine;
						const cloudKey = `cloud:${target.authority}:${key(eng, item.id)}`;
						const prev = records.get(cloudKey) ?? records.get(key(eng, item.id));
						const prevLabel = prev?.label;
						const prevUpdated = prev?.updated;
						const prevFile = prev?.file;
						const accepted = acceptCloud(eng, {
							id: item.id,
							cwd: item.cwd,
							label: item.label,
							created: item.created,
							updated: item.updated,
							...(item.file ? { file: item.file } : {}),
							provisional: false,
						}, target);
						if (!prev || prevLabel !== accepted.label || prevUpdated !== accepted.updated || prevFile !== accepted.file) {
							mutated = true;
						}
					}
					if (mutated) {
						await save();
					}
				}

				const out = projectTopSessionsByEngine(
					records.values(),
					rec => catalogVisible(rec) && sidebarHost(rec) === target.authority,
					rec => isRecordTurnActive(rec) || opened.has(identity(rec)),
					maxPerEngine,
					describe,
				);
				return { ok: scanResult.ok, sessions: out };
			} catch {
				return { ok: false, sessions: [] };
			}
		}),
		vscode.commands.registerCommand('aexus.agentEngines.planQuota', async (uri: vscode.Uri, refresh = false) => {
			const record = findCachedRecord(uri);
			if (!record || (record.engine !== 'codex' && record.engine !== 'antigravity')) { return undefined; }
			const engine = record.engine;
			const target = record.cloudProjectUri ? await ensureRecordCloudReady(record) : undefined;
			if (record.cloudProjectUri && !target) { return undefined; }
			const command = target ? (await resolveRemoteEngineInfo(engine, target)).command : await ensureEngineCommand(engine);
			if (!command) { return undefined; }
			const quota = await readPlanQuota(engine, command, target, refresh);
			const selected = getSessionConfig(record).model;
			const model = selected && selected !== 'default' ? selected : getCachedRuntimeCaps(engine, record.cwd, target?.authority).defaultModel;
			return quota && { ...quota, model, host: target?.alias };
		}),
		vscode.commands.registerCommand('aexus.agentEngines.info', async (uri: vscode.Uri) => {
			if (!sessionEngine(uri)) { return undefined; }
			const token = new vscode.CancellationTokenSource();
			try {
				const record = await getRecord(uri, token.token);
				const appDataDir = record.engine === 'antigravity' && !record.cloudProjectUri
					? (record.appDataDir ?? (isLocalCliSession(record.id) ? 'antigravity-cli' : 'antigravity'))
					: undefined;
				const nativeUnsupported = false;
				return {
					projectUri: recordProjectUri(record),
					label: record.label,
					nativeId: record.id,
					provisional: Boolean(record.provisional),
					unmaterialized: Boolean(record.unmaterialized),
					engine: record.engine,
					...(appDataDir ? { appDataDir } : {}),
					sessionConfig: getSessionConfig(record),
					secretary: !!record.secretary,
					nativeUnsupported,
				};
			} finally { token.dispose(); }
		}),
		vscode.commands.registerCommand('aexus.agentEngines.prefetch', async () => {
			// Intentionally a no-op: transcripts load lazily on open so hovering or listing
			// inactive remote sessions never triggers eager SSH forks or memory spikes.
			return undefined;
		}),
		vscode.commands.registerCommand('aexus.agentEngines.history', async (uri: vscode.Uri, limit?: number, offset = 0) => {
			if (!sessionEngine(uri)) { return undefined; }
			const token = new vscode.CancellationTokenSource();
			try {
				const record = await getRecord(uri, token.token);
				const resolved = await tryRuntimeForRecord(record);
				const turns = resolved
					? await resolved.engine.history(record, token.token).catch(() => [] as HistoryEntry[])
					: [];
				const messages = turns.map(entry => ({ role: entry.role, text: entry.role === 'user' ? visiblePrompt(entry.text, record.secretaryTemplate) : entry.text }));
				const cachedLast = lastTurnReplies.get(identity(record));
				const cachedNorm = cachedLast ? cachedLast.replace(/\s+/g, '') : '';
				let cachedAlreadyPresent = false;
				if (cachedNorm) {
					const norm = (s: string) => s.replace(/\s+/g, '');
					if (messages.some(m => m.role === 'assistant' && norm(m.text) === cachedNorm)) {
						cachedAlreadyPresent = true;
					}
				}
				if (cachedLast && !cachedAlreadyPresent && !messages.filter(m => m.role === 'assistant').map(m => m.text).join('').replace(/\s+/g, '').endsWith(cachedNorm)) {
					messages.push({ role: 'assistant', text: cachedLast });
				}
				const cachedError = lastTurnErrors.get(identity(record));
				const end = Math.max(0, messages.length - offset);
				const start = typeof limit === 'number' && limit > 0 ? Math.max(0, end - Math.floor(limit)) : 0;
				const slice = messages.slice(start, end);
				return {
					engine: record.engine,
					nativeId: record.id,
					messages: slice,
					total: messages.length,
					...(start > 0 ? { nextOffset: messages.length - start } : {}),
					...(cachedError ? { lastError: cachedError } : {}),
				};
			} finally { token.dispose(); }
		}),
		vscode.commands.registerCommand('aexus.agentEngines.steer', async (uri: vscode.Uri, text: string, refs: readonly {
			id: string; name: string; value?: vscode.Uri; image?: string; mimeType?: string;
		}[] = []) => {
			const record = findCachedRecord(uri);
			const pending = record?.engine === 'codex' && activeSteers.get(record);
			const steer = pending && await withCleanTimeout(pending, 15000, undefined);
			if (!steer) { return false; }
			await steer(text, refs.map(ref => ({
				id: ref.id, name: ref.name,
				value: ref.image ? { mimeType: ref.mimeType, data: async () => Buffer.from(ref.image!, 'base64') } : ref.value,
			})));
			return true;
		}),
		vscode.commands.registerCommand('aexus.agentEngines.stop', async (uri: vscode.Uri) => {
			const record = findCachedRecord(uri);
			if (!record) {
				return { stopped: false };
			}
			const stopped = await turnCoordinator.stop(identity(record), 2000, 3000);
			if (stopped) {
				updateItem(record);
			}
			return { stopped };
		}),
		vscode.commands.registerCommand('aexus.agentEngines.notifySystemResume', async () => {
			notifySystemResume();
			return { ok: true };
		}),
		vscode.commands.registerCommand('aexus.agentEngines.killSession', async (uri: vscode.Uri, options?: { readonly hostAlias?: string }) => {
			const record = findCachedRecord(uri);
			if (!record) {
				const rawScheme = uri?.scheme || '';
				const engineName = rawScheme.startsWith('aexus-') ? rawScheme.slice('aexus-'.length) : '';
				const sessionId = (uri?.path || '').replace(/^\/+/, '');
				if (engineName && sessionId && options?.hostAlias?.trim()) {
					const target = await resolveCloudHostTarget(options.hostAlias.trim()).catch(() => undefined);
					if (target && target.os !== 'windows') {
						await terminateRemotePersistentSessionsByPrefix(
							target,
							buildRemotePersistentPrefix(engineName, sessionId),
							{ killTree: true },
						).catch(() => undefined);
						return { killed: true };
					}
				}
				return { killed: false };
			}
			await turnCoordinator.forceRelease(identity(record));
			const resolved = await tryRuntimeForRecord(record).catch(() => undefined);
			if (resolved) {
				await resolved.engine.killSession?.(record).catch(() => undefined);
				if (resolved.engine.remoteTarget && resolved.engine.remoteTarget.os !== 'windows') {
					const extraOwners = new Set<string>();
					if (record.resourceId && record.resourceId !== record.id) { extraOwners.add(record.resourceId); }
					if (extraOwners.size > 0) {
						await Promise.all([...extraOwners].map(oid =>
							terminateRemotePersistentSessionsByPrefix(
								resolved.engine.remoteTarget!,
								buildRemotePersistentPrefix(record.engine, oid),
								{ killTree: true },
							).catch(() => undefined),
						));
					}
				}
			} else if (options?.hostAlias?.trim()) {
				const target = await resolveCloudHostTarget(options.hostAlias.trim()).catch(() => undefined);
				if (target && target.os !== 'windows') {
					const ownerIds = new Set<string>([record.id]);
					if (record.resourceId) { ownerIds.add(record.resourceId); }
					await Promise.all([...ownerIds].map(oid =>
						terminateRemotePersistentSessionsByPrefix(
							target,
							buildRemotePersistentPrefix(record.engine, oid),
							{ killTree: true },
						).catch(() => undefined),
					));
				}
			}
			updateItem(record);
			return { killed: true };
		}),
		vscode.commands.registerCommand('aexus.agentEngines.delete', async (uri: vscode.Uri) => {
			const token = new vscode.CancellationTokenSource();
			try {
				const record = await getRecord(uri, token.token);
				const matches = [...records.values()].filter(candidate => resource(candidate).toString() === uri.toString());
				if (matches.length !== 1 || matches[0] !== record) {
					throw new Error(vscode.l10n.t('Cannot identify a unique engine conversation for this resource.'));
				}
				await deleteRecord(record, token.token);
				void triggerImmediateSave();
				return true;
			} finally { token.dispose(); }
		}),
		vscode.commands.registerCommand('aexus.agentEngines.deleteProjectSessions', async (project: vscode.Uri) => {
			const token = new vscode.CancellationTokenSource();
			try {
				const matching: RecordEntry[] = [];
				if (isCloudUri(project)) {
					const targetCloud = normalizeCloudProjectUriString(project);
					const targetAuth = normalizeCloudAuthority(project.authority);
					const resolvedTarget = await resolveCloudHostTarget(project.authority).catch(() => undefined);
					const targetRemoteNorm = resolvedTarget
						? normalizeRemoteCwdForCompare(toRemoteNativePath(project.path || '/', resolvedTarget.os, resolvedTarget.remoteHome), resolvedTarget.os)
						: undefined;
					for (const candidate of records.values()) {
						if (candidate.cloudProjectUri === targetCloud) {
							matching.push(candidate);
							continue;
						}
						if (targetRemoteNorm && resolvedTarget && recordCloudAuthority(candidate) === targetAuth && candidate.cwd && normalizeRemoteCwdForCompare(candidate.cwd, resolvedTarget.os) === targetRemoteNorm) {
							matching.push(candidate);
						}
					}
				} else {
					const realpathCache = new Map<string, Promise<string>>();
					const canonical = (cwd: string) => {
						let cached = realpathCache.get(cwd);
						if (!cached) {
							cached = fs.realpath(cwd).catch(() => path.resolve(cwd));
							realpathCache.set(cwd, cached);
						}
						return cached;
					};
					const targetCwd = localPathKey(await canonical(project.fsPath));
					for (const candidate of records.values()) {
						if (candidate.cloudProjectUri) { continue; }
						if (localPathKey(await canonical(candidate.cwd)) === targetCwd) {
							matching.push(candidate);
						}
					}
				}
				let deletedCount = 0;
				const deletedResources: string[] = [];
				const deleteOneWithTimeout = async (candidate: RecordEntry) => {
					const perToken = new vscode.CancellationTokenSource();
					const resStr = resource(candidate).toString();
					try {
						const completed = await withCleanTimeout<boolean>(
							deleteRecord(candidate, perToken.token).then(() => true),
							5000,
							false,
						);
						if (!completed) {
							perToken.cancel();
							console.warn('ADE deleteProjectSessions: timed out deleting session, purging record', candidate.id);
							purgeRecordEntry(candidate);
						}
						deletedCount++;
						deletedResources.push(resStr);
					} catch (err) {
						console.warn('ADE deleteProjectSessions: failed session delete, purging stale record', candidate.id, err);
						if (purgeRecordEntry(candidate)) {
							deletedCount++;
							deletedResources.push(resStr);
						}
					} finally {
						perToken.dispose();
					}
				};
				try {
					const concurrency = 6;
					for (let i = 0; i < matching.length; i += concurrency) {
						await Promise.all(matching.slice(i, i + concurrency).map(deleteOneWithTimeout));
					}
				} finally {
					if (deletedCount > 0) { await triggerImmediateSave(); }
				}
				return { count: deletedCount, deletedResources };
			} finally { token.dispose(); }
		}),
		vscode.commands.registerCommand('aexus.agentEngines.rename', async (uri: vscode.Uri, label: string) => {
			const title = label.trim();
			if (!title || /[\r\n]/.test(title)) { throw new Error(vscode.l10n.t('Enter a non-empty single-line conversation name.')); }
			let record = findCachedRecord(uri);
			if (!record) {
				const definition = sessionEngine(uri);
				const rawId = uri.path.replace(/^\/+/, '');
				if (definition && rawId) {
					const engine = definition.id;
					const cancel = new vscode.CancellationTokenSource();
					try {
						const knownAuthorities = new Set<string>();
						for (const entry of cloudRuntimes.values()) {
							if (entry.alias) { knownAuthorities.add(entry.alias); }
						}
						for (const rec of records.values()) {
							const parsed = rec.cloudProjectUri ? parseCloudProjectUri(rec.cloudProjectUri) : undefined;
							if (parsed?.authority) { knownAuthorities.add(parsed.authority); }
						}
						let cloudMatched: { readonly authority: string; readonly nativeId: string } | undefined;
						if (rawId.startsWith('cloud-')) {
							for (const authority of knownAuthorities) {
								const prefix = `cloud-${normalizeCloudAuthority(authority)}-`;
								if (rawId.startsWith(prefix)) {
									cloudMatched = { authority, nativeId: rawId.slice(prefix.length) };
									break;
								}
							}
						}
						if (!cloudMatched) {
							const localCmd = await ensureEngineCommand(engine).catch(() => undefined);
							if (localCmd) {
								const localFound = await findSessionById(runtime(engine), rawId, cancel.token, defaultCwd()).catch(() => undefined);
								if (localFound) {
									record = accept(engine, localFound);
								}
							}
						}
						if (!record) {
							const authoritiesToProbe = cloudMatched ? [cloudMatched.authority] : [...knownAuthorities];
							const lookupId = cloudMatched ? cloudMatched.nativeId : rawId;
							for (const authority of authoritiesToProbe) {
								try {
									const target = await resolveCloudHostTarget(authority);
									const remote = await resolveRemoteEngineInfo(engine, target);
									if (!remote?.command) { continue; }
									const found = await findSessionById(runtimeForCloud(engine, remote.target, remote.command), lookupId, cancel.token);
									if (found) {
										record = acceptCloud(engine, found, remote.target);
										break;
									}
								} catch { /* try next authority */ }
							}
						}
					} finally {
						cancel.dispose();
					}
				}
			}
			if (!record) { throw new Error(vscode.l10n.t('The session is no longer available.')); }
			const result = await renameRecord(record, title);
			if (result === 'pending') {
				vscode.window.setStatusBarMessage?.(vscode.l10n.t('Draft name saved. It will sync after the first reply.'), 6000);
			}
			return result;
		}),
		vscode.commands.registerCommand('aexus.agentEngines.searchSessions', async (
			rawQuery: string,
			opts?: { readonly projectUri?: string; readonly enabledEngines?: readonly string[]; readonly maxResults?: number; readonly includeContent?: boolean },
		) => {
			const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
			const maxResults = Math.max(10, Math.min(120, Math.floor(typeof opts?.maxResults === 'number' ? opts.maxResults : 60)));
			const enabledSet = Array.isArray(opts?.enabledEngines) && opts.enabledEngines.length > 0
				? new Set(opts.enabledEngines.map(e => String(e).trim().toLowerCase().replace(/^aexus-/, '')))
				: undefined;
			const filterProject = typeof opts?.projectUri === 'string' && opts.projectUri.trim() ? opts.projectUri.trim().replace(/\/+$/, '').toLowerCase() : undefined;

			const candidates = [...records.values()]
				.filter(rec => {
					if (!catalogVisible(rec)) { return false; }
					if (enabledSet && !enabledSet.has(rec.engine.toLowerCase())) { return false; }
					if (filterProject) {
						const proj = recordProjectUri(rec).toString().replace(/\/+$/, '').toLowerCase();
						if (proj !== filterProject) { return false; }
					}
					return true;
				})
				.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));

			if (!query) {
				return {
					results: candidates.slice(0, maxResults).map(rec => ({
						session: describe(rec),
						matchSource: 'recent' as const,
					})),
					truncated: candidates.length > maxResults,
				};
			}

			const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
			const matchesAllTerms = (haystack: string): boolean => {
				const low = haystack.toLowerCase();
				return terms.every(t => low.includes(t));
			};
			const extractSnippet = (rawText: string): string | undefined => {
				const low = rawText.toLowerCase();
				let hitIdx = -1;
				for (const t of terms) {
					const idx = low.indexOf(t);
					if (idx < 0) { return undefined; }
					if (hitIdx < 0 || idx < hitIdx) { hitIdx = idx; }
				}
				if (hitIdx < 0) { return undefined; }
				const start = Math.max(0, hitIdx - 60);
				const end = Math.min(rawText.length, hitIdx + 140);
				let slice = rawText.slice(start, end)
					.replace(/\\n|\\r|\\t/g, ' ')
					.replace(/\\"/g, '"')
					.replace(/[{}\[\]"]/g, ' ')
					.replace(/\s+/g, ' ')
					.trim();
				if (slice.length > 160) {
					slice = slice.slice(0, 157) + '…';
				}
				return (start > 0 ? '…' : '') + slice + (end < rawText.length ? '…' : '');
			};

			const results: Array<{ readonly session: ReturnType<typeof describe>; readonly matchSource: 'title' | 'project' | 'content'; readonly snippet?: string }> = [];
			const matchedKeys = new Set<string>();
			const contentQueue: typeof candidates = [];

			for (const rec of candidates) {
				const label = rec.label || '';
				const projUri = recordProjectUri(rec);
				const projName = path.basename(projUri.path || '') || projUri.authority || '';
				const host = projUri.scheme === 'aexus-ssh' ? projUri.authority : 'Mac';
				const metaHaystack = `${label} ${projName} ${host} ${rec.engine} ${rec.id}`;
				if (matchesAllTerms(label)) {
					results.push({ session: describe(rec), matchSource: 'title' });
					matchedKeys.add(identity(rec));
				} else if (matchesAllTerms(metaHaystack)) {
					results.push({ session: describe(rec), matchSource: 'project' });
					matchedKeys.add(identity(rec));
				} else if (opts?.includeContent !== false && projUri.scheme === 'file') {
					contentQueue.push(rec);
				}
				if (results.length >= maxResults) {
					break;
				}
			}

			if (opts?.includeContent !== false && results.length < maxResults && contentQueue.length > 0) {
				const deadline = Date.now() + 2400;
				const maxScanFiles = Math.min(contentQueue.length, 220);
				const maxFileBytes = 3 * 1024 * 1024;
				const homeDir = os.homedir();
				for (let i = 0; i < maxScanFiles && results.length < maxResults && Date.now() < deadline; i++) {
					const rec = contentQueue[i];
					if (matchedKeys.has(identity(rec))) { continue; }
					const candidateFiles: string[] = [];
					if (rec.file && !rec.file.endsWith('.pb')) {
						candidateFiles.push(rec.file);
					}
					if (rec.engine === 'antigravity' && rec.id) {
						candidateFiles.push(path.join(homeDir, '.gemini', 'antigravity', 'brain', rec.id, '.system_generated', 'logs', 'transcript.jsonl'));
					}
					for (const filePath of candidateFiles) {
						try {
							const st = await fs.stat(filePath);
							if (!st.isFile() || st.size === 0 || st.size > maxFileBytes) { continue; }
							const raw = await fs.readFile(filePath, 'utf8');
							const snippet = extractSnippet(raw);
							if (snippet) {
								results.push({ session: describe(rec), matchSource: 'content', snippet });
								matchedKeys.add(identity(rec));
								break;
							}
						} catch {
							// File unreadable or missing; skip cleanly
						}
					}
				}
			}

			return { results, truncated: results.length >= maxResults };
		}),
	);
	// Lightweight event-driven watchers for native title stores so external renames
	// (Codex session_index.jsonl and Antigravity annotations/*.pbtxt) propagate immediately.
	const titleWatchers: FSWatcher[] = [];
	let titleWatchDisposed = false;
	let codexTitleWatchTimer: ReturnType<typeof setTimeout> | undefined;
	const agyTitleWatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const agyPendingIds = new Map<string, { ids: Set<string>; scanAll: boolean }>();

	const startNativeTitleWatchers = () => {
		const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
		const syncCodexIndexTitles = async () => {
			if (titleWatchDisposed) { return; }
			const titles = await readCodexSessionIndex(codexHome);
			if (titleWatchDisposed || !titles.size) { return; }
			let changed = false;
			for (const record of records.values()) {
				if (record.engine !== 'codex' || record.cloudProjectUri) { continue; }
				const entry = titles.get(record.id);
				if (entry && applyExternalTitle(record, entry.label, entry.updatedAt, true)) {
					changed = true;
				}
			}
			if (changed) { void save(); }
		};
		try {
			const watcher = watchFs(codexHome, { persistent: false }, (_eventType, filename) => {
				if (titleWatchDisposed) { return; }
				const name = typeof filename === 'string' ? filename : undefined;
				if (name && name !== 'session_index.jsonl') { return; }
				if (codexTitleWatchTimer) { clearTimeout(codexTitleWatchTimer); }
				codexTitleWatchTimer = setTimeout(() => {
					codexTitleWatchTimer = undefined;
					void syncCodexIndexTitles();
				}, 150);
			});
			watcher.on('error', () => { /* ignore transient fs.watch errors */ });
			titleWatchers.push(watcher);
		} catch { /* Codex home absent */ }

		const agyHomes = [
			path.join(os.homedir(), '.gemini', 'antigravity'),
			path.join(os.homedir(), '.gemini', 'antigravity-cli'),
		];
		for (const agyHome of agyHomes) {
			const annotationsDir = path.join(agyHome, 'annotations');
			const syncAgyAnnotations = async () => {
				if (titleWatchDisposed) { return; }
				const pending = agyPendingIds.get(agyHome);
				if (!pending) { return; }
				agyPendingIds.delete(agyHome);
				const ids = pending.scanAll
					? [...records.values()].filter(r => r.engine === 'antigravity' && !r.cloudProjectUri).map(r => r.id)
					: [...pending.ids];
				let changed = false;
				for (const id of ids) {
					if (titleWatchDisposed) { return; }
					const record = findLocalRecord('antigravity', id);
					if (!record) { continue; }
					const annotation = await readAntigravityAnnotationTitle(agyHome, id);
					if (annotation?.title && applyExternalTitle(record, annotation.title, annotation.mtimeMs, true)) {
						changed = true;
					}
				}
				if (changed) { void save(); }
			};
			try {
				const watcher = watchFs(annotationsDir, { persistent: false }, (_eventType, filename) => {
					if (titleWatchDisposed) { return; }
					const name = typeof filename === 'string' ? filename : undefined;
					if (name && !name.endsWith('.pbtxt')) { return; }
					let pending = agyPendingIds.get(agyHome);
					if (!pending) {
						pending = { ids: new Set<string>(), scanAll: false };
						agyPendingIds.set(agyHome, pending);
					}
					if (name) {
						pending.ids.add(name.slice(0, -'.pbtxt'.length));
					} else {
						pending.scanAll = true;
					}
					const prevTimer = agyTitleWatchTimers.get(agyHome);
					if (prevTimer) { clearTimeout(prevTimer); }
					agyTitleWatchTimers.set(agyHome, setTimeout(() => {
						agyTitleWatchTimers.delete(agyHome);
						void syncAgyAnnotations();
					}, 150));
				});
				watcher.on('error', () => { /* ignore transient fs.watch errors */ });
				titleWatchers.push(watcher);
			} catch { /* Antigravity annotations directory absent */ }
		}
	};
	startNativeTitleWatchers();
	context.subscriptions.push({
		dispose: () => {
			titleWatchDisposed = true;
			if (codexTitleWatchTimer) {
				clearTimeout(codexTitleWatchTimer);
				codexTitleWatchTimer = undefined;
			}
			for (const timer of agyTitleWatchTimers.values()) {
				clearTimeout(timer);
			}
			agyTitleWatchTimers.clear();
			agyPendingIds.clear();
			for (const watcher of titleWatchers) {
				try { watcher.close(); } catch { /* ignore */ }
			}
			titleWatchers.length = 0;
		},
	});

	void listenForCli(context).catch(error => console.error('ADE CLI', error));
}
