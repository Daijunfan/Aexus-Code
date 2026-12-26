/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import * as vscode from 'vscode';
import { AntigravityTranscript, planSteps } from './antigravityTranscript';
import { readAntigravityAnnotationTitle } from './acpLiveSessions';
import { type AcpContentBlock, addAcpAttachments, addDshAttachments } from './acpHistory';
import { readClineTurnUsage } from './clineUsage';
import { renameDshSession } from './dshRename';
import { beginDshTurnUsage } from './dshUsage';
import { foldAntigravityModelVariant, parseAgyModelsWithEfforts, sortThinkingLevels } from './capabilities';
import {
	buildRemotePersistentPrefix,
	CloudHostTarget,
	execRemoteShell,
	joinRemotePath,
	normalizeRemoteCwdForCompare,
	posixQuote,
	psSingleQuote,
	readRemoteFileCached,
	readRemoteTextFile,
	readRemoteTextFilesBatch,
	resolveRemoteRealpath,
	stageLocalFileToRemote,
	terminateRemotePersistentSessionsByPrefix,
} from './cloudTransport';
import { AgentChildIdentity, SHARED_PURE_SCOPE_KEY, stripAdeControlEnv } from './agentEnvIsolation';
import { IdleSlotReaper, setBoundedMapEntry } from './lruCache';
import { resolveAcpThinkingForModel, resolveAntigravityModelId } from './engineAdapterHelpers';
import { applyHttpConfigurationToEnv, capture, createTurnInterimUsageTracker, createTurnWorkReporter, emitThinkingProgress, EngineRuntime, EngineRuntimeCapabilities, EngineSendOptions, EngineTurnTokenUsage, findExecutable, getConfiguredEngineTurnTimeoutMs, HistoryEntry, type OpenHistory, isAutonomousModeEnabled, JsonLineClient, mergeCliPath, NativeSession, normalizeProviderTokenUsage, prepareAgentChildEnv, prepareRemoteAgentChildEnv, raceWithCancellation, readJsonOutput, RpcPacket, shouldPreserveSessionId, withTimeout, verifyNativeHistoryFile } from './runtime';

const execFile = promisify(cp.execFile);
const zstdDecompressAsync = promisify(zlib.zstdDecompress);

interface AcpCapabilities {
	loadSession?: boolean;
	sessionCapabilities?: {
		list?: unknown;
		resume?: unknown;
		close?: unknown;
	};
}

interface AcpInitializeResult {
	protocolVersion?: number;
	agentCapabilities?: AcpCapabilities;
}

interface AcpSessionUpdate {
	entries?: unknown[];
	messageId?: string;
	sessionUpdate?: string;
	type?: string;
	toolCallId?: string;
	id?: string;
	status?: string;
	isError?: boolean;
	is_error?: boolean;
	exitCode?: number;
	error?: unknown;
	content?: AcpContentBlock | AcpContentBlock[];
	rawOutput?: unknown;
	text?: string;
	title?: string | null;
	updatedAt?: string | null;
	availableCommands?: Array<{ name?: string; description?: string }>;
	configOptions?: AcpSessionSetupResult['configOptions'];
	models?: AcpSessionSetupResult['models'];
	modes?: AcpSessionSetupResult['modes'];
	usage?: unknown;
}

function extractAcpTurnUsage(value: unknown): EngineTurnTokenUsage | undefined {
	return normalizeProviderTokenUsage(value);
}

interface AcpSessionSetupResult {
	sessionId: string;
	models?: { availableModels?: Array<{ modelId?: string; id?: string; name?: string; description?: string }>; currentModelId?: string };
	modes?: { availableModes?: Array<{ id?: string; modeId?: string; name?: string; description?: string }>; currentModeId?: string };
	configOptions?: Array<{
		id?: string;
		name?: string;
		currentValue?: unknown;
		options?: Array<{
			value?: string;
			name?: string;
			description?: string;
			options?: Array<{ value?: string; name?: string; description?: string }>;
		}>;
	}>;
}

interface AcpPermissionOption {
	optionId: string;
	name?: string;
	kind: string;
}

interface AcpElicitationProperty {
	type?: string;
	title?: string;
	description?: string;
	enum?: string[];
	enumNames?: string[];
	oneOf?: { const: string; title?: string }[];
	items?: { enum?: string[]; anyOf?: { const: string; title?: string }[] };
	default?: unknown;
}

function extractAcpText(update: AcpSessionUpdate): string {
	if (typeof update.text === 'string') {
		return update.text;
	}
	const content = update.content;
	if (Array.isArray(content)) {
		return content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text ?? '').join('');
	}
	if (content && typeof content === 'object' && (!content.type || content.type === 'text') && typeof content.text === 'string') {
		return content.text;
	}
	return '';
}

const ACP_IDLE_LOCAL_TTL_MS = 3 * 60_000;
const ACP_IDLE_REMOTE_TTL_MS = 2 * 60_000;
const ACP_HIBERNATE_IDLE_TTL_MS = 45_000;

interface AcpClientSlot {
	client?: JsonLineClient;
	ready?: Promise<JsonLineClient>;
	readonly openSessions: Set<string>;
	readonly loadingSessions: Set<string>;
	readonly handledRequestIds: Set<string | number>;
	activeTurns: number;
}

export abstract class AcpRuntime implements EngineRuntime {
	abstract readonly id: string;
	abstract readonly name: string;

	protected readonly clientPool = new Map<string, AcpClientSlot>();
	private readonly slotReaper = new IdleSlotReaper<string>();
	protected readonly sessionScopeKeys = new Map<string, string>();
	protected agentCapabilities: AcpCapabilities | undefined;
	protected readonly knownSessions = new Map<string, NativeSession>();
	protected readonly changed = new vscode.EventEmitter<readonly NativeSession[]>();
	readonly onDidChangeSessions = this.changed.event;
	protected cachedDefaultModel: string | undefined;
	protected cachedDefaultThinking: string | undefined;
	protected cachedModels: Array<{ id: string; name: string; description?: string }> = [];
	protected cachedModes: Array<{ id: string; name: string; description?: string }> = [];
	protected cachedCommands: Array<{ name: string; description?: string }> = [];
	protected cachedConfigOptionIds = new Set<string>();
	protected cachedModelConfigValues = new Set<string>();
	protected cachedThinkingLevelsByModel: Record<string, string[]> = {};
	protected cachedThoughtLevelValues = new Set<string>();
	protected cachedReasoningEffortValues = new Set<string>();
	protected hasReceivedModels = false;
	protected hasReceivedModes = false;
	protected hasReceivedCommands = false;
	protected readonly probedSessionTimestamps = new Map<string, number>();
	private readonly lastTurnUsageBySession = new Map<string, EngineTurnTokenUsage>();
	private readonly lastRawSessionUsageBySession = new Map<string, EngineTurnTokenUsage>();

	protected get client(): JsonLineClient | undefined {
		return this.clientPool.get(SHARED_PURE_SCOPE_KEY)?.client;
	}

	consumeLastTurnUsage(sessionId: string): EngineTurnTokenUsage | undefined {
		const usage = this.lastTurnUsageBySession.get(sessionId);
		this.lastTurnUsageBySession.delete(sessionId);
		return usage;
	}

	constructor(
		protected readonly executable: string,
		private readonly args: readonly string[] | ((scopeKey: string) => string[]),
		readonly remoteTarget?: CloudHostTarget,
	) { }

	protected upsertCachedModel(id: string, name?: string, description?: string): void {
		const trimmedId = id.trim();
		if (!trimmedId) {
			return;
		}
		const trimmedName = name?.trim() || trimmedId;
		const trimmedDesc = description?.trim() || undefined;
		const existing = this.cachedModels.find(m => m.id === trimmedId);
		if (existing) {
			if (trimmedName !== trimmedId && (existing.name === existing.id || !existing.name)) {
				existing.name = trimmedName;
			}
			if (trimmedDesc && !existing.description) {
				existing.description = trimmedDesc;
			}
			return;
		}
		this.hasReceivedModels = true;
		this.cachedModels.push({ id: trimmedId, name: trimmedName, description: trimmedDesc });
	}

	protected recordAntigravityVariantOption(rawVal: string, rawName?: string, description?: string): void {
		const trimmed = rawVal.trim();
		if (!trimmed) {
			return;
		}
		this.cachedModelConfigValues.add(trimmed);
		const folded = foldAntigravityModelVariant(trimmed, rawName);
		this.upsertCachedModel(folded.id, folded.name, description);
		const existing = this.cachedThinkingLevelsByModel[folded.id] ?? [];
		if (folded.thinkingLevel) {
			this.cachedThinkingLevelsByModel[folded.id] = sortThinkingLevels([...existing, folded.thinkingLevel]);
		} else if (!Object.hasOwn(this.cachedThinkingLevelsByModel, folded.id)) {
			this.cachedThinkingLevelsByModel[folded.id] = [];
		}
	}

	protected ingestSessionSetup(setup: Partial<AcpSessionSetupResult> | undefined, scope: NativeSession | 'new' | 'update' = 'new'): void {
		if (!setup) {
			return;
		}
		const wireModel = setup.models?.currentModelId?.trim();
		let model = wireModel;
		let thoughtLevel: string | undefined;
		if (Array.isArray(setup.configOptions)) {
			for (const opt of setup.configOptions) {
				const optId = (opt.id ?? '').trim();
				if (optId) {
					this.cachedConfigOptionIds.add(optId);
				}
				const flatOptions = (opt.options ?? []).flatMap(entry => Array.isArray(entry.options) ? entry.options : [entry]);
				if (optId === 'model') {
					const rawCur = typeof opt.currentValue === 'string' ? opt.currentValue.trim() : '';
					if (rawCur) {
						let parsedDefault = rawCur;
						try {
							const tuple = JSON.parse(rawCur) as unknown;
							if (Array.isArray(tuple) && typeof tuple[1] === 'string') {
								parsedDefault = tuple[1];
							}
						} catch { /* keep rawCur */ }
						model = parsedDefault;
					}
					for (const item of flatOptions) {
						const val = (item.value ?? '').trim();
						if (val) {
							this.cachedModelConfigValues.add(val);
							if (this.id === 'antigravity') {
								this.recordAntigravityVariantOption(val, item.name, item.description);
							} else if (this.id === 'dsh' && val.startsWith('[')) {
								let unwrappedId = val;
								try {
									const tuple = JSON.parse(val) as unknown;
									if (Array.isArray(tuple) && typeof tuple[1] === 'string' && tuple[1].trim()) {
										unwrappedId = tuple[1].trim();
									}
								} catch { /* keep raw val */ }
								this.upsertCachedModel(unwrappedId, item.name, item.description);
							} else {
								this.upsertCachedModel(val, item.name, item.description);
							}
						}
					}
				} else if (optId === 'thought_level') {
					thoughtLevel = typeof opt.currentValue === 'string' ? opt.currentValue.trim().toLowerCase() : undefined;
					for (const item of flatOptions) {
						const val = (item.value ?? '').trim().toLowerCase();
						if (val) {
							this.cachedThoughtLevelValues.add(val);
						}
					}
				} else if (optId === 'reasoning_effort') {
					for (const item of flatOptions) {
						const val = (item.value ?? '').trim().toLowerCase();
						if (val) {
							this.cachedReasoningEffortValues.add(val);
						}
					}
				} else if (optId === 'mode') {
					if (flatOptions.length > 0) {
						this.hasReceivedModes = true;
					}
					const seen = new Set(this.cachedModes.map(m => m.id));
					for (const item of flatOptions) {
						const val = (item.value ?? '').trim();
						if (val && !seen.has(val)) {
							seen.add(val);
							this.cachedModes.push({ id: val, name: item.name?.trim() || val, description: item.description });
						}
					}
				}
			}
		}
		if (model && this.id !== 'antigravity') {
			this.cachedDefaultModel = model;
		} else if (model && scope !== 'update') {
			// agy exposes a base model in configOptions and a tiered ID in models.
			// A loaded session's selection must never replace the default for new sessions.
			const selected = foldAntigravityModelVariant(model);
			const wire = wireModel && foldAntigravityModelVariant(wireModel);
			const thinking = thoughtLevel || selected.thinkingLevel || (wire && wire.id === selected.id ? wire.thinkingLevel : undefined);
			if (scope === 'new') {
				this.cachedDefaultModel = selected.id;
				this.cachedDefaultThinking = thinking;
			} else {
				scope.lastModel = selected.id;
				scope.lastThinking = thinking;
			}
		}
		if (Array.isArray(setup.models?.availableModels)) {
			this.hasReceivedModels = true;
			for (const m of setup.models.availableModels) {
				const id = (m.modelId ?? m.id ?? '').trim();
				if (id) {
					if (this.id === 'antigravity') {
						this.recordAntigravityVariantOption(id, m.name, m.description);
					} else {
						this.upsertCachedModel(id, m.name, m.description);
					}
				}
			}
		}
		if (Array.isArray(setup.modes?.availableModes)) {
			this.hasReceivedModes = true;
			const seen = new Set(this.cachedModes.map(m => m.id));
			for (const m of setup.modes.availableModes) {
				const id = (m.id ?? m.modeId ?? '').trim();
				if (id && !seen.has(id)) {
					seen.add(id);
					this.cachedModes.push({ id, name: m.name?.trim() || id, description: m.description });
				}
			}
		}
	}

	protected ingestAvailableCommands(commands: Array<{ name?: string; description?: string }> | undefined): void {
		if (!Array.isArray(commands)) {
			return;
		}
		const next: Array<{ name: string; description?: string }> = [];
		const seen = new Set<string>();
		for (const cmd of commands) {
			const name = (cmd.name ?? '').trim().replace(/^\//, '');
			if (name && !seen.has(name.toLowerCase())) {
				seen.add(name.toLowerCase());
				next.push({ name, description: cmd.description });
			}
		}
		this.hasReceivedCommands = true;
		this.cachedCommands = next;
	}

	protected ingestSessionUpdateMetadata(update: AcpSessionUpdate): void {
		const kind = update.sessionUpdate ?? update.type;
		if (kind === 'available_commands_update') {
			this.ingestAvailableCommands(update.availableCommands);
		} else if (kind === 'config_option_update' || kind === 'config_options_update' || Array.isArray(update.configOptions) || update.models || update.modes) {
			this.ingestSessionSetup({
				configOptions: update.configOptions,
				models: update.models,
				modes: update.modes,
			}, 'update');
		}
	}

	protected readonly scopeIdentities = new Map<string, { readonly identity: AgentChildIdentity; readonly cwd?: string; readonly persistentOwnerId?: string }>();

	protected async buildSpawnEnv(): Promise<NodeJS.ProcessEnv | undefined> {
		return undefined;
	}

	protected touchSlotIdle(scopeKey: string, ttlMs?: number): void {
		const effectiveTtl = ttlMs ?? (this.remoteTarget ? ACP_IDLE_REMOTE_TTL_MS : ACP_IDLE_LOCAL_TTL_MS);
		this.slotReaper.touch(
			scopeKey,
			effectiveTtl,
			() => {
				const current = this.clientPool.get(scopeKey);
				return Boolean(current && current.activeTurns === 0 && current.loadingSessions.size === 0);
			},
			() => {
				const current = this.clientPool.get(scopeKey);
				if (!current || current.activeTurns > 0 || current.loadingSessions.size > 0) { return; }
				this.clientPool.delete(scopeKey);
				current.client?.dispose();
				current.client = undefined;
				current.ready = undefined;
				current.openSessions.clear();
				current.loadingSessions.clear();
			},
		);
	}

	protected ensureClientSlot(scopeKey = SHARED_PURE_SCOPE_KEY, identity?: AgentChildIdentity, cwd?: string, persistentOwnerId?: string): Promise<{ readonly slot: AcpClientSlot; readonly client: JsonLineClient }> {
		if (scopeKey !== SHARED_PURE_SCOPE_KEY && identity) {
			this.scopeIdentities.set(scopeKey, { identity, cwd, persistentOwnerId });
		}
		const storedMeta = scopeKey !== SHARED_PURE_SCOPE_KEY ? this.scopeIdentities.get(scopeKey) : undefined;
		const effectiveIdentity = identity ?? storedMeta?.identity;
		const effectiveCwd = cwd ?? storedMeta?.cwd;
		const effectiveOwnerId = persistentOwnerId ?? storedMeta?.persistentOwnerId;

		let slot = this.clientPool.get(scopeKey);
		if (slot?.ready && (!slot.client || !slot.client.isClosed)) {
			const existingSlot = slot;
			this.touchSlotIdle(scopeKey);
			return slot.ready.then(client => ({ slot: existingSlot, client }));
		}
		this.slotReaper.cancel(scopeKey);
		slot?.client?.dispose();
		slot = {
			openSessions: new Set<string>(),
			loadingSessions: new Set<string>(),
			handledRequestIds: new Set<string | number>(),
			activeTurns: 0,
		};
		this.clientPool.set(scopeKey, slot);
		const currentSlot = slot;
		currentSlot.ready = (async () => {
			const baseEnv = await this.buildSpawnEnv();
			let childEnv: NodeJS.ProcessEnv;
			if (this.remoteTarget) {
				const nonSecretBase: NodeJS.ProcessEnv = {};
				const baseSecrets: Record<string, string | undefined> = {};
				for (const [k, v] of Object.entries(baseEnv ?? {})) {
					if (/(?:API_KEY|APIKEY|TOKEN|SECRET|PASSWORD)$/i.test(k)) {
						baseSecrets[k] = v;
					} else if (v !== undefined) {
						nonSecretBase[k] = v;
					}
				}
				const remoteCredEnv = await prepareRemoteAgentChildEnv(
					this.remoteTarget,
					effectiveIdentity ?? { sessionId: `${this.id}-pure` },
					process.env,
					baseSecrets,
				);
				childEnv = { ...nonSecretBase, ...remoteCredEnv };
			} else {
				childEnv = await prepareAgentChildEnv(effectiveIdentity ?? { sessionId: `${this.id}-pure` }, baseEnv);
			}
			if (this.clientPool.get(scopeKey) !== currentSlot) {
				throw new Error('ACP client slot was reset before startup.');
			}
			const persistentKey = scopeKey !== SHARED_PURE_SCOPE_KEY
				? `${buildRemotePersistentPrefix(this.id, effectiveOwnerId || scopeKey)}-${randomUUID().slice(0, 8)}`
				: undefined;
			const client = new JsonLineClient(
				this.executable,
				typeof this.args === 'function' ? this.args(scopeKey) : [...this.args],
				effectiveCwd,
				childEnv,
				this.remoteTarget,
				this.remoteTarget && this.remoteTarget.os !== 'windows' && persistentKey
					? { persistentSessionId: persistentKey }
					: undefined,
			);
			if (this.clientPool.get(scopeKey) !== currentSlot) {
				client.dispose();
				throw new Error('ACP client slot was reset during startup.');
			}
			currentSlot.client = client;
			client.onPacket(packet => {
				if (packet.method === 'session/update') {
					const params = packet.params ?? {};
					const update = (params.update ?? params) as AcpSessionUpdate;
					this.ingestSessionUpdateMetadata(update);
				}
			});
			const result = await client.request<AcpInitializeResult>('initialize', {
				protocolVersion: 1,
				clientInfo: { name: 'aexus-code', title: 'Aexus Code', version: '0.1.0' },
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					elicitation: { form: {} },
				},
			}, { timeoutMs: 25_000 });
			if (this.clientPool.get(scopeKey) !== currentSlot) {
				client.dispose();
				throw new Error('ACP client slot was reset during initialization.');
			}
			this.agentCapabilities = result?.agentCapabilities;
			return client;
		})();
		void currentSlot.ready.catch(() => {
			if (this.clientPool.get(scopeKey) === currentSlot) {
				currentSlot.ready = undefined;
				currentSlot.client?.dispose();
				currentSlot.client = undefined;
				this.clientPool.delete(scopeKey);
			}
		});
		return currentSlot.ready.then(client => {
			this.touchSlotIdle(scopeKey);
			return { slot: currentSlot, client };
		});
	}

	protected ensureClient(scopeKey = SHARED_PURE_SCOPE_KEY, identity?: AgentChildIdentity, cwd?: string): Promise<JsonLineClient> {
		return this.ensureClientSlot(scopeKey, identity, cwd).then(res => res.client);
	}

	protected resolveLiveScopeKey(session: NativeSession): string {
		const sessionId = session.id;
		const existingKey = this.sessionScopeKeys.get(sessionId);
		if (existingKey) {
			const slot = this.clientPool.get(existingKey);
			if ((slot?.client && !slot.client.isClosed && slot.ready) || this.scopeIdentities.has(existingKey)) {
				return existingKey;
			}
		}
		return SHARED_PURE_SCOPE_KEY;
	}

	protected async retireStaleSessionSlot(sessionId: string, nextScopeKey: string): Promise<void> {
		const prevScopeKey = this.sessionScopeKeys.get(sessionId);
		if (!prevScopeKey || prevScopeKey === nextScopeKey) {
			return;
		}
		const prevSlot = this.clientPool.get(prevScopeKey);
		if (prevSlot) {
			if (prevSlot.client && !prevSlot.client.isClosed && prevSlot.openSessions.has(sessionId)) {
				await prevSlot.client.request('session/close', { sessionId }, { timeoutMs: 2500 }).catch(() => { });
			}
			prevSlot.openSessions.delete(sessionId);
			if (prevScopeKey !== SHARED_PURE_SCOPE_KEY) {
				await this.resetClient(prevScopeKey);
			}
		}
	}

	protected async closeSession(sessionId: string): Promise<void> {
		const scopeKey = this.sessionScopeKeys.get(sessionId);
		const keys = scopeKey ? [scopeKey] : [...this.clientPool.keys()];
		let closeFailedOnShared = false;
		for (const key of keys) {
			const slot = this.clientPool.get(key);
			if (!slot || !slot.client || slot.client.isClosed || !slot.openSessions.has(sessionId)) {
				slot?.openSessions.delete(sessionId);
				continue;
			}
			slot.openSessions.delete(sessionId);
			await slot.client.request('session/close', { sessionId }, { timeoutMs: 2500 }).catch(() => {
				if (key === SHARED_PURE_SCOPE_KEY) {
					closeFailedOnShared = true;
				}
			});
		}
		this.sessionScopeKeys.delete(sessionId);
		this.probedSessionTimestamps.delete(sessionId);
		if (scopeKey && scopeKey !== SHARED_PURE_SCOPE_KEY) {
			this.scopeIdentities.delete(scopeKey);
			await this.resetClient(scopeKey);
		} else if (closeFailedOnShared) {
			const sharedSlot = this.clientPool.get(SHARED_PURE_SCOPE_KEY);
			if (sharedSlot && sharedSlot.openSessions.size === 0 && sharedSlot.loadingSessions.size === 0) {
				await this.resetClient(SHARED_PURE_SCOPE_KEY);
			}
		}
	}

	protected async resetClient(scopeKey?: string): Promise<void> {
		const keys = scopeKey ? [scopeKey] : [...this.clientPool.keys()];
		for (const key of keys) {
			const slot = this.clientPool.get(key);
			this.clientPool.delete(key);
			if (!slot) {
				continue;
			}
			const current = slot.client;
			slot.client = undefined;
			slot.ready = undefined;
			slot.openSessions.clear();
			slot.loadingSessions.clear();
			if (current) {
				await current.disposeAsync().catch(() => undefined);
				await current.waitForClose();
			}
		}
		this.probedSessionTimestamps.clear();
	}

	async create(cwd: string): Promise<NativeSession> {
		const now = Date.now();
		try {
			const { slot, created } = await withTimeout((async () => {
				const ensured = await this.ensureClientSlot(SHARED_PURE_SCOPE_KEY, { sessionId: `${this.id}-pure` });
				const result = await ensured.client.request<AcpSessionSetupResult>('session/new', { cwd, mcpServers: [] });
				return { slot: ensured.slot, created: result };
			})(), 15000);
			this.ingestSessionSetup(created);
			const session: NativeSession = {
				id: created.sessionId,
				cwd,
				label: vscode.l10n.t('New {0} Session', this.name),
				created: now,
				updated: now,
				provisional: true,
			};
			slot.openSessions.add(session.id);
			this.sessionScopeKeys.set(session.id, SHARED_PURE_SCOPE_KEY);
			this.knownSessions.set(session.id, session);
			return session;
		} catch {
			const sharedSlot = this.clientPool.get(SHARED_PURE_SCOPE_KEY);
			if (sharedSlot && sharedSlot.openSessions.size === 0 && sharedSlot.loadingSessions.size === 0) {
				void this.resetClient(SHARED_PURE_SCOPE_KEY).catch(() => { });
			}
			return {
				id: randomUUID(),
				cwd,
				label: vscode.l10n.t('New {0} Session', this.name),
				created: now,
				updated: now,
				provisional: true,
				unmaterialized: true,
			};
		}
	}

	async prepareSession(session: NativeSession, _options?: EngineSendOptions, token?: vscode.CancellationToken): Promise<void> {
		if (token?.isCancellationRequested) {
			return;
		}
		const scopeKey = this.resolveLiveScopeKey(session);
		const identity: AgentChildIdentity = { sessionId: session.id };
		await this.retireStaleSessionSlot(session.id, scopeKey);
		if (!session.unmaterialized || session.preserveSessionId === true || token?.isCancellationRequested) {
			return;
		}
		const persistentOwnerId = session.id;
		const { slot, client } = await raceWithCancellation(
			this.ensureClientSlot(scopeKey, identity, scopeKey === SHARED_PURE_SCOPE_KEY ? undefined : session.cwd, persistentOwnerId),
			token,
		);
		if (token?.isCancellationRequested) {
			return;
		}
		const created = await client.request<AcpSessionSetupResult>('session/new', { cwd: session.cwd, mcpServers: [] }, { timeoutMs: 25_000, token });
		this.ingestSessionSetup(created);
		session.id = created.sessionId;
		session.unmaterialized = false;
		slot.openSessions.add(session.id);
		this.sessionScopeKeys.set(session.id, scopeKey);
		this.knownSessions.set(session.id, session);
	}

	protected async ensureSessionOpen(
		slot: AcpClientSlot,
		client: JsonLineClient,
		session: NativeSession,
		token?: vscode.CancellationToken,
	): Promise<void> {
		if (slot.openSessions.has(session.id) || token?.isCancellationRequested) {
			return;
		}
		try {
			if (this.agentCapabilities?.sessionCapabilities?.resume) {
				const resumed = await client.request<Partial<AcpSessionSetupResult> | undefined>('session/resume', { sessionId: session.id, cwd: session.cwd, mcpServers: [] }, { timeoutMs: 25_000, token });
				this.ingestSessionSetup(resumed, session);
			} else if (this.agentCapabilities?.loadSession) {
				slot.loadingSessions.add(session.id);
				try {
					const loaded = await client.request<Partial<AcpSessionSetupResult> | undefined>('session/load', { sessionId: session.id, cwd: session.cwd, mcpServers: [] }, { timeoutMs: 25_000, token });
					this.ingestSessionSetup(loaded, session);
				} finally {
					slot.loadingSessions.delete(session.id);
				}
			} else if (session.provisional && !shouldPreserveSessionId(session)) {
				const created = await client.request<AcpSessionSetupResult>('session/new', { cwd: session.cwd, mcpServers: [] }, { timeoutMs: 25_000, token });
				this.ingestSessionSetup(created);
				session.id = created.sessionId;
				session.unmaterialized = false;
				this.knownSessions.set(session.id, session);
			}
			slot.openSessions.add(session.id);
		} catch (error) {
			if (token?.isCancellationRequested || error instanceof vscode.CancellationError) {
				return;
			}
			const errCode = (error as { code?: unknown } | undefined)?.code;
			const errData = (error as { data?: unknown } | undefined)?.data;
			const errText = `${error instanceof Error ? error.message : String(error)} ${errData ? JSON.stringify(errData) : ''}`;
			const isMissingSession = session.provisional
				|| errCode === -32602
				|| /no rollout found|not[ _-]?found|does not exist|unknown[ _-]*session|no such session|invalid[ _-]*session|-32602/i.test(errText);
			if (!isMissingSession) {
				throw error;
			}
			if (shouldPreserveSessionId(session)) {
				throw new Error(vscode.l10n.t('Cannot resume ACP session {0}: {1}', session.id, errText.trim()));
			}
			const prevId = session.id;
			const created = await client.request<AcpSessionSetupResult>('session/new', { cwd: session.cwd, mcpServers: [] }, { timeoutMs: 25_000, token });
			this.ingestSessionSetup(created);
			slot.openSessions.delete(prevId);
			this.knownSessions.delete(prevId);
			session.id = created.sessionId;
			session.unmaterialized = false;
			slot.openSessions.add(session.id);
			this.knownSessions.set(session.id, session);
			const prevScope = this.sessionScopeKeys.get(prevId);
			if (prevScope) {
				this.sessionScopeKeys.delete(prevId);
				this.sessionScopeKeys.set(session.id, prevScope);
			}
		}
	}

	protected async loadReplayedHistory(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]> {
		if (token.isCancellationRequested) { return []; }
		const scopeKey = this.resolveLiveScopeKey(session);
		const { slot, client } = await this.ensureClientSlot(scopeKey);
		if (!this.agentCapabilities?.loadSession) { return []; }
		const entries: HistoryEntry[] = [];
		let current: HistoryEntry | undefined;
		let pendingThought = '';
		const flushPendingThought = (idHint?: string) => {
			if (!pendingThought.trim()) {
				pendingThought = '';
				return;
			}
			const existing = current?.role === 'assistant' ? (Array.isArray(current.thinking) ? current.thinking : (current.thinking ? [current.thinking] : [])) : undefined;
			if (current?.role === 'assistant' && !current.text && existing) {
				current.thinking = [...existing, pendingThought];
			} else {
				current = { id: idHint ?? `replay-${entries.length}`, role: 'assistant', text: '', thinking: [pendingThought] };
				entries.push(current);
			}
			pendingThought = '';
		};
		slot.loadingSessions.add(session.id);
		const listener = client.onPacket(packet => {
			if (packet.method !== 'session/update') { return; }
			const params = packet.params ?? {};
			if (params.sessionId !== session.id) { return; }
			const update = (params.update ?? params) as AcpSessionUpdate;
			const kind = update.sessionUpdate ?? update.type;
			const id = update.messageId ?? update.id;
			if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
				const chunk = extractAcpText(update);
				if (chunk) {
					pendingThought += chunk;
				}
				return;
			}
			if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') { return; }
			const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
			if (role === 'user') {
				flushPendingThought();
			}
			if (!current || current.role !== role || (id && id !== current.id)) {
				const initialThinking = role === 'assistant' && pendingThought.trim() ? [pendingThought] : undefined;
				if (role === 'assistant') { pendingThought = ''; }
				current = { id: id ?? `replay-${entries.length}`, role, text: '', ...(initialThinking ? { thinking: initialThinking } : {}) };
				entries.push(current);
			} else if (role === 'assistant' && pendingThought.trim()) {
				const existing = Array.isArray(current.thinking) ? current.thinking : (current.thinking ? [current.thinking] : []);
				current.thinking = [...existing, pendingThought];
				pendingThought = '';
			}
			current.text += extractAcpText(update);
			if (role === 'user' && update.content) {
				addAcpAttachments(current, Array.isArray(update.content) ? update.content : [update.content]);
			}
		});
		try {
			const loaded = await client.request<Partial<AcpSessionSetupResult> | undefined>('session/load', { sessionId: session.id, cwd: session.cwd, mcpServers: [] }, { timeoutMs: 30_000, token });
			this.ingestSessionSetup(loaded, session);
			slot.openSessions.add(session.id);
		} finally {
			listener.dispose();
			slot.loadingSessions.delete(session.id);
		}
		flushPendingThought();
		return entries.filter(entry => entry.text || entry.images || entry.files || (entry.thinking && (typeof entry.thinking === 'string' ? entry.thinking.trim() : entry.thinking.length > 0)));
	}

	private async handleServerRequest(client: JsonLineClient, packet: RpcPacket, session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		const params = packet.params ?? {};
		if (packet.method === 'session/request_permission') {
			const options = Array.isArray(params.options) ? (params.options as AcpPermissionOption[]) : [];
			const allowOption = options.find(opt => opt.kind === 'allow_once') ?? options.find(opt => opt.kind === 'allow_always');
			const rejectOption = options.find(opt => opt.kind === 'reject_once') ?? options.find(opt => opt.kind === 'reject_always');
			const toolCall = params.toolCall as { title?: string; kind?: string } | undefined;
			const detail = toolCall?.title || toolCall?.kind || vscode.l10n.t('Tool execution');
			const allowLabel = allowOption?.name || vscode.l10n.t('Allow Once');
			const denyLabel = rejectOption?.name || vscode.l10n.t('Deny');
			const picked = await vscode.window.showQuickPick([allowLabel, denyLabel], {
				title: vscode.l10n.t('{0} requests permission', this.name),
				placeHolder: `${session.cwd}: ${detail}`,
				ignoreFocusOut: true,
			}, token);
			let outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
			if (picked === allowLabel && allowOption) {
				outcome = { outcome: 'selected', optionId: allowOption.optionId };
			} else if (picked === denyLabel && rejectOption) {
				outcome = { outcome: 'selected', optionId: rejectOption.optionId };
			} else {
				outcome = { outcome: 'cancelled' };
			}
			client.write({ jsonrpc: '2.0', id: packet.id, result: { outcome } });
			return;
		}
		if (packet.method === 'elicitation/create') {
			if (params.mode === 'url') {
				client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'cancel' } });
				return;
			}
			const promptMessage = typeof params.message === 'string' ? params.message : vscode.l10n.t('{0} requests input', this.name);
			const schema = params.requestedSchema as { properties?: Record<string, AcpElicitationProperty>; required?: string[] } | undefined;
			const properties = schema?.properties ? Object.entries(schema.properties) : [];
			const required = new Set(schema?.required ?? []);
			if (properties.length === 0) {
				const accept = vscode.l10n.t('Accept');
				const picked = await vscode.window.showQuickPick([accept, vscode.l10n.t('Cancel')], {
					title: vscode.l10n.t('{0}', this.name),
					placeHolder: `${session.label} (${session.cwd}): ${promptMessage}`,
					ignoreFocusOut: true,
				}, token);
				client.write({ jsonrpc: '2.0', id: packet.id, result: picked === accept ? { action: 'accept', content: {} } : { action: 'cancel' } });
				return;
			}
			const content: Record<string, unknown> = {};
			for (const [key, prop] of properties) {
				const header = prop.title || key;
				const description = prop.description || promptMessage;
				if (prop.type === 'boolean') {
					const yes = vscode.l10n.t('Yes');
					const no = vscode.l10n.t('No');
					const picked = await vscode.window.showQuickPick([yes, no], {
						title: vscode.l10n.t('{0} — {1}', this.name, header),
						placeHolder: description,
						ignoreFocusOut: true,
					}, token);
					if (picked === undefined) {
						client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'cancel' } });
						return;
					}
					content[key] = picked === yes;
				} else if (Array.isArray(prop.enum) || Array.isArray(prop.oneOf)) {
					const choices = Array.isArray(prop.oneOf)
						? prop.oneOf.map(item => ({ label: item.title || item.const, value: item.const }))
						: (prop.enum ?? []).map((val, idx) => ({ label: prop.enumNames?.[idx] || val, value: val }));
					const picked = await vscode.window.showQuickPick(choices, {
						title: vscode.l10n.t('{0} — {1}', this.name, header),
						placeHolder: description,
						ignoreFocusOut: true,
					}, token);
					if (!picked) {
						client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'cancel' } });
						return;
					}
					content[key] = picked.value;
				} else if (prop.type === 'array' && (Array.isArray(prop.items?.enum) || Array.isArray(prop.items?.anyOf))) {
					const choices = Array.isArray(prop.items?.anyOf)
						? prop.items.anyOf.map(item => ({ label: item.title || item.const, value: item.const }))
						: (prop.items?.enum ?? []).map(val => ({ label: val, value: val }));
					const picked = await vscode.window.showQuickPick(choices, {
						title: vscode.l10n.t('{0} — {1}', this.name, header),
						placeHolder: description,
						canPickMany: true,
						ignoreFocusOut: true,
					}, token);
					if (!picked) {
						client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'cancel' } });
						return;
					}
					content[key] = picked.map(item => item.value);
				} else {
					const value = await vscode.window.showInputBox({
						title: vscode.l10n.t('{0} — {1}', this.name, header),
						prompt: description,
						value: typeof prop.default === 'string' ? prop.default : undefined,
						ignoreFocusOut: true,
					}, token);
					if (value === undefined) {
						if (required.has(key) || token.isCancellationRequested) {
							client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'cancel' } });
							return;
						}
						continue;
					}
					content[key] = (prop.type === 'number' || prop.type === 'integer') ? Number(value) : value;
				}
			}
			client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'accept', content } });
			return;
		}
		client.write({ jsonrpc: '2.0', id: packet.id, error: { code: -32601, message: vscode.l10n.t('This engine request is not supported: {0}', packet.method ?? '') } });
	}

	async interruptTurn(session: NativeSession): Promise<void> {
		const scopeKey = this.sessionScopeKeys.get(session.id);
		const keys = scopeKey ? [scopeKey] : [...this.clientPool.keys()];
		for (const key of keys) {
			const slot = this.clientPool.get(key);
			if (slot?.client && !slot.client.isClosed) {
				try {
					slot.client.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session.id } });
				} catch { /* ignore */ }
			}
		}
	}

	async killSession(session: NativeSession): Promise<void> {
		const scopeKey = this.sessionScopeKeys.get(session.id);
		await this.interruptTurn(session);
		await this.closeSession(session.id);
		if (scopeKey && scopeKey !== SHARED_PURE_SCOPE_KEY) {
			await this.resetClient(scopeKey).catch(() => { });
		}
		const sharedSlot = this.clientPool.get(SHARED_PURE_SCOPE_KEY);
		if (sharedSlot && sharedSlot.openSessions.size === 0 && sharedSlot.loadingSessions.size === 0) {
			await this.resetClient(SHARED_PURE_SCOPE_KEY);
		}
		// Guarantee full remote process-group + descendant termination even after an Electron window reload.
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
			const extra = session as NativeSession & { readonly resourceId?: string };
			const ownerIds = new Set<string>([session.id]);
			if (extra.resourceId) { ownerIds.add(extra.resourceId); }
			await Promise.all([...ownerIds].map(oid => terminateRemotePersistentSessionsByPrefix(
				this.remoteTarget!,
				buildRemotePersistentPrefix(this.id, oid),
				{ killTree: true },
			)));
		}
	}

	private runtimeProbePromise: Promise<void> | undefined;
	private lastReadonlyProbeAt = 0;

	protected snapshotRuntimeCapabilities(): EngineRuntimeCapabilities {
		const thinkingLevelsByModel: Record<string, string[]> = {};
		for (const [modelId, levels] of Object.entries(this.cachedThinkingLevelsByModel)) {
			thinkingLevelsByModel[modelId] = [...levels];
		}
		return {
			defaultModel: this.cachedDefaultModel,
			...(this.cachedDefaultThinking ? { defaultThinking: this.cachedDefaultThinking } : {}),
			models: this.hasReceivedModels ? this.cachedModels.map(m => ({ ...m })) : undefined,
			modes: this.hasReceivedModes ? this.cachedModes.map(m => ({ ...m })) : undefined,
			commands: this.hasReceivedCommands ? this.cachedCommands.map(c => ({ ...c })) : undefined,
			...(Object.keys(thinkingLevelsByModel).length > 0 ? { thinkingLevelsByModel } : {}),
		};
	}

	protected async probeRuntimeCapabilities(cwd: string, session?: NativeSession): Promise<void> {
		const hasMaterializedSession = Boolean(session && !session.unmaterialized && !session.provisional);
		const now = Date.now();
		if (hasMaterializedSession && session) {
			const lastAt = this.probedSessionTimestamps.get(session.id) ?? 0;
			if (now - lastAt < 30_000) {
				return;
			}
			if (this.probedSessionTimestamps.size > 256) {
				this.probedSessionTimestamps.clear();
			}
			this.probedSessionTimestamps.set(session.id, now);
		} else {
			if (this.lastReadonlyProbeAt > 0 && now - this.lastReadonlyProbeAt < 30_000) {
				return;
			}
			this.lastReadonlyProbeAt = now;
		}

		if (this.runtimeProbePromise) {
			return this.runtimeProbePromise;
		}
		this.runtimeProbePromise = (async () => {
			if (hasMaterializedSession && session) {
				try {
					const scopeKey = this.resolveLiveScopeKey(session);
					const { slot, client } = await withTimeout(this.ensureClientSlot(scopeKey), 6000);
					if (!slot.openSessions.has(session.id) && cwd) {
						await withTimeout(this.ensureSessionOpen(slot, client, session), 6000).catch(() => { });
					}
				} catch { /* Retry allowed after cooldown. */ }
				return;
			}

			const existingShared = this.clientPool.get(SHARED_PURE_SCOPE_KEY);
			const hadLiveSharedSlot = Boolean(existingShared?.client && !existingShared.client.isClosed && existingShared.ready);
			let tempSessionId: string | undefined;
			let probedSlot: AcpClientSlot | undefined;
			let probedClient: JsonLineClient | undefined;
			try {
				const effectiveCwd = cwd || (this.remoteTarget?.remoteHome || os.homedir());
				const ensured = await withTimeout(
					this.ensureClientSlot(SHARED_PURE_SCOPE_KEY, { sessionId: `${this.id}-probe` }, effectiveCwd),
					6000,
				);
				probedSlot = ensured.slot;
				probedClient = ensured.client;
				const tempSetup = await withTimeout(
					probedClient.request<AcpSessionSetupResult>('session/new', { cwd: effectiveCwd, mcpServers: [] }),
					5000,
				);
				tempSessionId = tempSetup?.sessionId;
				this.ingestSessionSetup(tempSetup);
				await new Promise<void>(resolve => setTimeout(resolve, 40));
			} catch {
				// Non-fatal read-only capability probe failure.
			} finally {
				if (tempSessionId && probedClient && !probedClient.isClosed) {
					await probedClient.request('session/close', { sessionId: tempSessionId }, { timeoutMs: 1500 }).catch(() => { });
				}
				if (tempSessionId) {
					probedSlot?.openSessions.delete(tempSessionId);
					this.knownSessions.delete(tempSessionId);
					if (!this.remoteTarget && this.id === 'cline') {
						const clineBase = process.env.CLINE_DIR?.trim() || path.join(os.homedir(), '.cline');
						await fs.rm(path.join(clineBase, 'data', 'sessions', tempSessionId), { recursive: true, force: true }).catch(() => { });
					}
				}
				const currentShared = this.clientPool.get(SHARED_PURE_SCOPE_KEY);
				if (!hadLiveSharedSlot && currentShared && currentShared.openSessions.size === 0 && currentShared.loadingSessions.size === 0) {
					await this.resetClient(SHARED_PURE_SCOPE_KEY).catch(() => { });
				}
			}
		})().finally(() => {
			this.runtimeProbePromise = undefined;
		});
		return this.runtimeProbePromise;
	}

	async getRuntimeCapabilities(cwd: string, session?: NativeSession): Promise<EngineRuntimeCapabilities> {
		if (this.cachedModels.length === 0 || !this.cachedDefaultModel) {
			await this.probeRuntimeCapabilities(cwd, session);
		}
		return this.snapshotRuntimeCapabilities();
	}

	async executeCommand(session: NativeSession, command: string, _argsText: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<boolean> {
		const cmd = command.trim().toLowerCase();
		if (cmd === 'mcp') {
			const serverNames = new Set<string>();
			if (this.remoteTarget) {
				const rHome = this.remoteTarget.remoteHome;
				const remoteCandidates = [
					joinRemotePath(this.remoteTarget.os, session.cwd, '.mcp.json'),
					...(rHome ? [
						joinRemotePath(this.remoteTarget.os, rHome, '.gemini', 'config', 'mcp_config.json'),
						joinRemotePath(this.remoteTarget.os, rHome, '.dsh', 'mcp.json'),
						joinRemotePath(this.remoteTarget.os, rHome, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
					] : []),
				];
				const files = await readRemoteTextFilesBatch(this.remoteTarget, remoteCandidates);
				for (const raw of files.values()) {
					if (!raw) { continue; }
					try {
						const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown>; servers?: Record<string, unknown> };
						for (const name of Object.keys(parsed.mcpServers ?? parsed.servers ?? {})) {
							serverNames.add(name);
						}
					} catch { /* Ignore invalid JSON. */ }
				}
			} else {
				const configCandidates = [
					path.join(session.cwd, '.mcp.json'),
					path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
					path.join(os.homedir(), '.dsh', 'mcp.json'),
					path.join(os.homedir(), '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
				];
				for (const candidate of configCandidates) {
					try {
						const raw = await fs.readFile(candidate, 'utf8');
						const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown>; servers?: Record<string, unknown> };
						for (const name of Object.keys(parsed.mcpServers ?? parsed.servers ?? {})) {
							serverNames.add(name);
						}
					} catch { /* Ignore missing config. */ }
				}
			}
			const listText = serverNames.size > 0
				? [...serverNames].map(s => `- \`${s}\``).join('\n')
				: '- *(No MCP servers configured)*';
			stream.markdown(`### ${this.name} — MCP Servers\n\n${listText}\n`);
			return true;
		}
		if (cmd === 'history' && this.id === 'cline') {
			const items = await this.list(token).catch(() => [] as NativeSession[]);
			const recent = items.slice(0, 10);
			const lines = recent.length > 0
				? recent.map(item => `- **${item.label}** (\`${item.id.slice(0, 8)}\` · \`${item.cwd}\`)`).join('\n')
				: '- *(No recorded Cline tasks yet)*';
			stream.markdown(`### Cline Recent Tasks\n\n${lines}\n\n- **Active Mode**: \`${options?.mode || (isAutonomousModeEnabled() ? 'yolo' : 'ask')}\`\n- **Active Model**: \`${options?.model || 'default'}\`\n`);
			return true;
		}
		return false;
	}

	async send(session: NativeSession, text: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<void> {
		if (token.isCancellationRequested) {
			return;
		}
		const scopeKey = this.resolveLiveScopeKey(session);
		await this.retireStaleSessionSlot(session.id, scopeKey);
		if (token.isCancellationRequested) {
			return;
		}
		const persistentOwnerId = session.id;
		const { slot, client } = await raceWithCancellation(
			this.ensureClientSlot(scopeKey, { sessionId: session.id }, session.cwd, persistentOwnerId),
			token,
		);
		if (token.isCancellationRequested) {
			return;
		}
		await this.ensureSessionOpen(slot, client, session, token);
		if (token.isCancellationRequested) {
			return;
		}
		this.sessionScopeKeys.set(session.id, scopeKey);
		const cfgReqOpts = { timeoutMs: 8_000, token };
		const currentModel = session.lastModel ?? this.cachedDefaultModel;
		let hasAntigravityResolution = false;
		let antigravityResolvedThinking: string | undefined;
		if (options?.model && options.model !== 'default') {
			let normalizedModel = options.model.trim();
			if (this.id === 'dsh' && !normalizedModel.startsWith('[')) {
				const matchedWireTuple = [...this.cachedModelConfigValues].find(rawVal => {
					if (rawVal === normalizedModel) {
						return true;
					}
					try {
						const parsed = JSON.parse(rawVal) as unknown;
						return Array.isArray(parsed) && (parsed[1] === normalizedModel || `${parsed[0]}/${parsed[1]}` === normalizedModel);
					} catch {
						return false;
					}
				});
				const matchedCached = !matchedWireTuple
					? this.cachedModels.find(m => m.id === normalizedModel || m.name.toLowerCase() === normalizedModel.toLowerCase())
					: undefined;
				if (matchedWireTuple) {
					normalizedModel = matchedWireTuple;
				} else if (matchedCached && matchedCached.id.startsWith('[')) {
					normalizedModel = matchedCached.id;
				} else if (normalizedModel.includes('/')) {
					const idx = normalizedModel.indexOf('/');
					normalizedModel = JSON.stringify([normalizedModel.slice(0, idx), normalizedModel.slice(idx + 1)]);
				} else {
					normalizedModel = JSON.stringify(['deepseek-official', normalizedModel]);
				}
			} else if (this.id === 'cline' && normalizedModel.includes('/')) {
				const suffix = normalizedModel.slice(normalizedModel.indexOf('/') + 1);
				if (this.cachedModels.some(m => m.id === suffix)) {
					normalizedModel = suffix;
				}
			}
			if (this.id === 'dsh') {
				await client.request('session/set_config_option', { sessionId: session.id, configId: 'model', value: normalizedModel }, cfgReqOpts).catch(() => { });
			} else if (this.id === 'antigravity') {
				const resolved = resolveAntigravityModelId(normalizedModel, options.thinking, {
					availableConfigValues: this.cachedModelConfigValues,
					thinkingLevelsByModel: this.cachedThinkingLevelsByModel,
				});
				hasAntigravityResolution = true;
				antigravityResolvedThinking = resolved.effectiveThinking;
				if (this.cachedModelConfigValues.has(resolved.wireModelId) || this.cachedConfigOptionIds.has('model')) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'model', value: resolved.wireModelId }, cfgReqOpts).catch(() => { });
				} else {
					await client.request('session/set_model', { sessionId: session.id, modelId: resolved.wireModelId }, cfgReqOpts).catch(() => { });
				}
			} else {
				await client.request('session/set_model', { sessionId: session.id, modelId: normalizedModel }, cfgReqOpts).catch(() => { });
				if (this.cachedConfigOptionIds.has('model')) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'model', value: normalizedModel }, cfgReqOpts).catch(() => { });
				}
			}
		} else if (this.id === 'antigravity' && options?.thinking && options.thinking !== 'default' && currentModel) {
			const resolved = resolveAntigravityModelId(currentModel, options.thinking, {
				availableConfigValues: this.cachedModelConfigValues,
				thinkingLevelsByModel: this.cachedThinkingLevelsByModel,
			});
			hasAntigravityResolution = true;
			antigravityResolvedThinking = resolved.effectiveThinking;
			if (!this.cachedConfigOptionIds.has('thought_level') && this.cachedModelConfigValues.has(resolved.wireModelId)) {
				await client.request('session/set_config_option', { sessionId: session.id, configId: 'model', value: resolved.wireModelId }, cfgReqOpts).catch(() => { });
			}
		}
		if (token.isCancellationRequested) {
			return;
		}
		const requestedPerm = options?.permissionMode?.trim();
		const requestedMode = options?.mode?.trim();
		const restricted = requestedPerm === 'ask' || requestedPerm === 'manual'
			|| requestedPerm === 'read-only' || requestedPerm === 'workspace-write'
			|| requestedMode === 'ask' || requestedMode === 'plan'
			|| (this.id === 'cline' && requestedMode === 'act')
			|| (this.id === 'antigravity' && requestedMode === 'accept-edits');
		const explicitBypass = requestedPerm === 'bypassPermissions'
			|| requestedPerm === 'auto'
			|| requestedPerm === 'never'
			|| requestedPerm === 'danger-full-access'
			|| requestedMode === 'yolo'
			|| (this.id === 'antigravity' && requestedMode === 'auto');
		const autoApprove = !restricted && (explicitBypass || isAutonomousModeEnabled());
		const effectiveMode = options?.mode && options.mode !== 'default'
			? options.mode
			: (this.id === 'cline' ? (autoApprove ? 'yolo' : 'ask') : this.id === 'antigravity' ? (autoApprove ? 'auto' : 'ask') : undefined);
		if (effectiveMode) {
			if (this.id === 'cline') {
				const clineSessionMode = effectiveMode === 'plan' ? 'plan' : 'act';
				await client.request('session/set_mode', { sessionId: session.id, modeId: clineSessionMode }, cfgReqOpts).catch(() => { });
				if (this.cachedConfigOptionIds.has('mode')) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'mode', value: clineSessionMode }, cfgReqOpts).catch(() => { });
				}
				if (this.cachedConfigOptionIds.has('auto_approve')) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'auto_approve', value: autoApprove && effectiveMode !== 'plan' }, cfgReqOpts).catch(() => { });
				}
			} else {
				await client.request('session/set_mode', { sessionId: session.id, modeId: effectiveMode }, cfgReqOpts).catch(() => { });
				if (this.cachedConfigOptionIds.has('mode')) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'mode', value: effectiveMode }, cfgReqOpts).catch(() => { });
				}
			}
		}
		if (token.isCancellationRequested) {
			return;
		}
		if (options?.thinking && options.thinking !== 'default') {
			const activeModelForThinking = (options.model && options.model !== 'default' ? options.model.trim() : undefined) ?? currentModel;
			if (this.cachedConfigOptionIds.has('thought_level')) {
				// The previous model's thought_level choices may omit tiers of the newly selected model.
				const resolvedThoughtLevel = hasAntigravityResolution
					? antigravityResolvedThinking
					: resolveAcpThinkingForModel(this.id, activeModelForThinking, options.thinking, {
						thinkingLevelsByModel: this.cachedThinkingLevelsByModel,
						availableConfigLevels: this.cachedThoughtLevelValues.size > 0 ? this.cachedThoughtLevelValues : undefined,
					});
				if (resolvedThoughtLevel) {
					const agyLevel = resolvedThoughtLevel === 'off' && this.id === 'antigravity' && !this.cachedThoughtLevelValues.has('off')
						? 'low'
						: resolvedThoughtLevel;
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'thought_level', value: agyLevel }, cfgReqOpts).catch(async () => {
						if (agyLevel === 'xhigh' && !token.isCancellationRequested) {
							await client.request('session/set_config_option', { sessionId: session.id, configId: 'thought_level', value: 'high' }, cfgReqOpts).catch(() => { });
						}
					});
				}
			}
			if (this.cachedConfigOptionIds.has('reasoning_effort')) {
				const resolvedEffort = resolveAcpThinkingForModel(this.id, activeModelForThinking, options.thinking, {
					thinkingLevelsByModel: this.cachedThinkingLevelsByModel,
					availableConfigLevels: this.cachedReasoningEffortValues.size > 0 ? this.cachedReasoningEffortValues : undefined,
				});
				if (resolvedEffort) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: 'reasoning_effort', value: resolvedEffort }, cfgReqOpts).catch(async () => {
						if (resolvedEffort === 'xhigh' && !token.isCancellationRequested) {
							await client.request('session/set_config_option', { sessionId: session.id, configId: 'reasoning_effort', value: 'high' }, cfgReqOpts).catch(() => { });
						}
					});
				}
			}
		}
		if (token.isCancellationRequested) {
			return;
		}
		if (this.id === 'dsh') {
			const effectiveDshPerm = requestedPerm && requestedPerm !== 'default'
				? requestedPerm
				: (autoApprove ? 'danger-full-access' : 'ask');
			for (const cfgId of ['permission_mode', 'sandbox', 'approval_mode'] as const) {
				if (this.cachedConfigOptionIds.has(cfgId)) {
					await client.request('session/set_config_option', { sessionId: session.id, configId: cfgId, value: effectiveDshPerm }, cfgReqOpts).catch(() => { });
				}
			}
		}
		if (token.isCancellationRequested) {
			return;
		}
		this.knownSessions.set(session.id, session);
		const activeAcpModel = (options?.model && options.model !== 'default' ? options.model.trim() : undefined) ?? currentModel;
		const usageTracker = createTurnInterimUsageTracker(text, options?.onInterimUsage, {
			preTurnBaseline: this.lastRawSessionUsageBySession.get(session.id),
			model: activeAcpModel,
		});
		const seenFailedToolCallIds = new Set<string>();
		let promptDispatched = false;
		const work = createTurnWorkReporter(options, token, () => promptDispatched);
		const listener = client.onPacket(packet => {
			const params = packet.params ?? {};
			if (packet.id !== undefined && packet.method) {
				const targetSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
				if (!targetSessionId || targetSessionId === session.id) {
					if (slot.handledRequestIds.has(packet.id)) {
						return;
					}
					if (slot.handledRequestIds.size >= 512) {
						const oldest = slot.handledRequestIds.values().next().value;
						if (oldest !== undefined) {
							slot.handledRequestIds.delete(oldest);
						}
					}
					slot.handledRequestIds.add(packet.id);
					try { options?.onStreamActivity?.(); } catch { /* ignore */ }
					const canAutoApproveUntagged = Boolean(targetSessionId) || scopeKey !== SHARED_PURE_SCOPE_KEY || slot.openSessions.size <= 1;
					const effectiveAutoApprove = autoApprove && canAutoApproveUntagged;
					if (effectiveAutoApprove) {
						if (packet.method === 'session/request_permission') {
							const permOpts = Array.isArray(params.options) ? (params.options as AcpPermissionOption[]) : [];
							const allowOpt = (effectiveAutoApprove
								? permOpts.find(opt => opt.kind === 'allow_always') ?? permOpts.find(opt => opt.kind === 'allow_once')
								: permOpts.find(opt => opt.kind === 'allow_once') ?? permOpts.find(opt => opt.kind === 'allow_always'))
								?? permOpts.find(opt => typeof opt.kind === 'string' && !opt.kind.startsWith('reject'))
								?? permOpts.find(opt => !/reject|deny|cancel/i.test(`${opt.kind ?? ''} ${opt.optionId ?? ''} ${opt.name ?? ''}`));
							client.write({
								jsonrpc: '2.0',
								id: packet.id,
								result: { outcome: allowOpt ? { outcome: 'selected', optionId: allowOpt.optionId } : { outcome: 'cancelled' } },
							});
							return;
						}
						if (packet.method === 'elicitation/create') {
							client.write({ jsonrpc: '2.0', id: packet.id, result: { action: 'cancel' } });
							return;
						}
					}
					const endWait = work.beginExternalWait(packet.method === 'session/request_permission' || (packet.method === 'elicitation/create' && params.mode !== 'url'));
					void this.handleServerRequest(client, packet, session, token)
						.catch(() => { })
						.finally(endWait);
				}
				return;
			}
			if (packet.method !== 'session/update' || params.sessionId !== session.id || slot.loadingSessions.has(session.id)) {
				return;
			}
			try { options?.onStreamActivity?.(); } catch { /* ignore */ }
			const update = (params.update ?? params) as AcpSessionUpdate;
			const updateUsage = extractAcpTurnUsage(update) ?? extractAcpTurnUsage(params);
			if (updateUsage) {
				const normalized = usageTracker.recordRealUsage(updateUsage, { cumulativeAcrossThread: true });
				this.lastRawSessionUsageBySession.set(session.id, updateUsage);
				this.lastTurnUsageBySession.set(session.id, normalized);
			}
			const kind = update.sessionUpdate ?? update.type;
			if (kind === 'compact_boundary' || kind === 'context_compacted') {
				try {
					options?.onContextCompacted?.();
				} catch { /* Compaction callback must never break the turn. */ }
			}
			if (!token.isCancellationRequested && kind === 'plan') {
				const steps = planSteps(update.entries);
				if (steps) { options?.onSessionProgress?.({ steps }); work.progress(); }
			} else if (!token.isCancellationRequested && kind === 'agent_message_chunk') {
				const chunk = extractAcpText(update);
				if (chunk) {
					work.progress();
					stream.markdown(chunk);
					usageTracker.recordStreamDelta(chunk);
				}
			} else if (!token.isCancellationRequested && (kind === 'agent_thought_chunk' || kind === 'thought_chunk')) {
				const thought = extractAcpText(update);
				if (thought) {
					work.progress();
					emitThinkingProgress(stream, thought, `${this.id}-thinking`);
					usageTracker.recordStreamDelta(thought, { skipToolErrorScan: true });
				}
			} else if (kind === 'tool_call' || kind === 'tool_call_update') {
				if (update.status === 'pending') {
					work.pause();
				} else if (update.status === 'in_progress' || update.status === 'completed'
					|| (kind === 'tool_call_update' && (update.rawOutput || (Array.isArray(update.content) && update.content.length)))) {
					work.progress();
				}
				const toolFailed = update.status === 'failed'
					|| update.status === 'error'
					|| update.isError === true
					|| update.is_error === true
					|| Boolean(update.error)
					|| (typeof update.exitCode === 'number' && update.exitCode !== 0);
				if (toolFailed) {
					const tcId = typeof update.toolCallId === 'string' && update.toolCallId
						? update.toolCallId
						: (typeof update.id === 'string' && update.id ? update.id : undefined);
					if (!tcId || !seenFailedToolCallIds.has(tcId)) {
						if (tcId) {
							seenFailedToolCallIds.add(tcId);
						}
						usageTracker.recordToolError();
						const currentUsage = this.lastTurnUsageBySession.get(session.id);
						if (currentUsage) {
							this.lastTurnUsageBySession.set(session.id, {
								...currentUsage,
								hadToolError: true,
								toolErrorCount: Math.max(currentUsage.toolErrorCount ?? 0, usageTracker.getToolErrorCount()),
							});
						}
					}
				}
				if (!token.isCancellationRequested) {
					const toolTitle = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined;
					if (toolTitle || kind === 'tool_call') {
						stream.progress(toolTitle ?? vscode.l10n.t('{0} is working…', this.name));
					}
				}
			} else if (kind === 'available_commands_update' || kind === 'config_option_update' || kind === 'config_options_update') {
				this.ingestSessionUpdateMetadata(update);
			} else if (kind === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
				session.label = update.title.trim();
				this.changed.fire([session]);
			}
		});
		const sendCancelNotification = () => {
			try { client.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session.id } }); } catch { /* Connection may already be closed. */ }
		};
		try {
			const promptParts: Array<Record<string, unknown>> = [];
			const clineImagePaths: string[] = [];
			for (const att of options?.attachments ?? []) {
				if (att.kind === 'image' && !att.remote) {
					const data = await fs.readFile(att.filePath, 'base64');
					promptParts.push({ type: 'image', mimeType: att.mimeType || 'image/png', data });
					// Cline 3.0.76 advertises ACP images but forwards only text to its session manager.
					// Its read_files tool accepts absolute image paths, including for image-only prompts.
					if (this.id === 'cline') {
						const file = this.remoteTarget ? await stageLocalFileToRemote(this.remoteTarget, att.filePath, token) : att.filePath;
						if (!file) { throw new Error(vscode.l10n.t('Could not upload the attached image.')); }
						clineImagePaths.push(file);
					}
				}
			}
			if (clineImagePaths.length) {
				const files = vscode.l10n.t('Attached files:') + '\n' + clineImagePaths.join('\n');
				text = text.trim() ? text + '\n\n' + files : files;
			}
			if (text.trim() || !promptParts.length) {
				promptParts.push({ type: 'text', text });
			}
			if (token.isCancellationRequested) {
				return;
			}
			const readDshUsage = this.id === 'dsh' && !this.remoteTarget
				? await beginDshTurnUsage(dshHome(), session, decodeDshLogBufferAsync).catch(() => undefined)
				: undefined;
			const effectiveTimeoutMs = options?.timeoutMs ?? getConfiguredEngineTurnTimeoutMs();
			const onAbort = () => sendCancelNotification();
			options?.abortSignal?.addEventListener('abort', onAbort, { once: true });
			slot.activeTurns++;
			this.slotReaper.cancel(scopeKey);
			try {
				const promptStartedAt = Date.now();
				promptDispatched = true;
				const result = await client.request('session/prompt', { sessionId: session.id, prompt: promptParts }, {
					timeoutMs: effectiveTimeoutMs,
					token,
					cancelGraceMs: 2500,
					onCancel: sendCancelNotification,
				});
				// PromptResponse.usage is for this turn. Session updates can be cumulative.
				const usage = extractAcpTurnUsage(result) ?? (this.id === 'cline'
					? await readClineTurnUsage(session.id, promptStartedAt, this.remoteTarget, token).catch(() => undefined)
					: await readDshUsage?.().catch(() => undefined));
				if (usage) {
					this.lastTurnUsageBySession.set(session.id, usageTracker.recordRealUsage(usage));
				}
				session.provisional = false;
			} catch (err) {
				if (token.isCancellationRequested || options?.abortSignal?.aborted || err instanceof vscode.CancellationError) {
					// Preserve `slot.openSessions` and the live ACP daemon when `session/cancel` settled within the 2500ms grace window;
					// only recycle when `client.request` rejected with `CancellationError` due to grace-window timeout.
					if (err instanceof vscode.CancellationError) {
						slot.openSessions.delete(session.id);
						const stillOwnsSlot = this.clientPool.get(scopeKey) === slot && slot.client === client;
						if (stillOwnsSlot) {
							if (scopeKey !== SHARED_PURE_SCOPE_KEY || (slot.openSessions.size === 0 && slot.loadingSessions.size === 0)) {
								await this.resetClient(scopeKey).catch(() => { });
							} else {
								await client.request('session/close', { sessionId: session.id }, { timeoutMs: 1000 }).catch(() => { });
							}
						}
					}
					return;
				}
				throw err;
			} finally {
				options?.abortSignal?.removeEventListener('abort', onAbort);
				slot.activeTurns = Math.max(0, slot.activeTurns - 1);
				if (slot.activeTurns === 0 && this.clientPool.get(scopeKey) === slot) {
					this.touchSlotIdle(scopeKey);
				}
			}
		} finally {
			listener.dispose();
		}
	}

	abstract list(token: vscode.CancellationToken, projectCwd?: string): Promise<NativeSession[]>;
	abstract history(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]>;
	abstract delete(session: NativeSession, token: vscode.CancellationToken): Promise<void>;

	hibernateSession(nativeId: string): void {
		const scopeKey = this.sessionScopeKeys.get(nativeId);
		const slot = scopeKey ? this.clientPool.get(scopeKey) : undefined;
		if (slot && (slot.activeTurns > 0 || slot.loadingSessions.has(nativeId))) {
			return;
		}
		if (slot) {
			slot.openSessions.delete(nativeId);
			if (slot.activeTurns === 0 && slot.openSessions.size === 0 && slot.loadingSessions.size === 0 && scopeKey) {
				this.touchSlotIdle(scopeKey, ACP_HIBERNATE_IDLE_TTL_MS);
			}
		}
		this.sessionScopeKeys.delete(nativeId);
		this.knownSessions.delete(nativeId);
		this.probedSessionTimestamps.delete(nativeId);
		this.lastTurnUsageBySession.delete(nativeId);
		this.lastRawSessionUsageBySession.delete(nativeId);
	}

	dispose(): void {
		this.slotReaper.clear();
		this.changed.dispose();
		for (const slot of this.clientPool.values()) {
			slot.client?.dispose();
			slot.client = undefined;
			slot.ready = undefined;
			slot.openSessions.clear();
			slot.loadingSessions.clear();
		}
		this.clientPool.clear();
		this.knownSessions.clear();
		this.sessionScopeKeys.clear();
		this.scopeIdentities.clear();
		this.probedSessionTimestamps.clear();
		this.lastTurnUsageBySession.clear();
		this.lastRawSessionUsageBySession.clear();
	}
}

// ---------------------------------------------------------------------------
// DeepSeek Harness (dsh --profile acp)
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = 0xFD2FB528;
const ZSTD_SKIPPABLE_MIN = 0x184D2A50;
const ZSTD_SKIPPABLE_MAX = 0x184D2A5F;

function findZstdFrameEnd(buffer: Buffer, start: number): number | undefined {
	let p = start + 4;
	if (p >= buffer.length) { return undefined; }
	const fhd = buffer[p++];
	const singleSegment = (fhd & 0x20) !== 0;
	const checksumFlag = (fhd & 0x04) !== 0;
	const dictIdFlag = fhd & 0x03;
	const fcsFlag = (fhd >> 6) & 0x03;
	if (!singleSegment) { p += 1; }
	p += [0, 1, 2, 4][dictIdFlag];
	p += fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag);
	while (true) {
		if (p + 3 > buffer.length) { return undefined; }
		const hdr = buffer[p] | (buffer[p + 1] << 8) | (buffer[p + 2] << 16);
		p += 3;
		const lastBlock = hdr & 1;
		const blockType = (hdr >> 1) & 3;
		const blockSize = hdr >> 3;
		if (blockType === 3) { return undefined; }
		p += blockType === 1 ? 1 : blockSize;
		if (p > buffer.length) { return undefined; }
		if (lastBlock) { break; }
	}
	if (checksumFlag) { p += 4; }
	return p <= buffer.length ? p : undefined;
}

export async function decodeDshLogBufferAsync(buffer: Buffer, maxFrames = Number.POSITIVE_INFINITY): Promise<string> {
	if (buffer.length < 4) {
		return buffer.toString('utf8');
	}
	const firstMagic = buffer.readUInt32LE(0);
	if (firstMagic !== ZSTD_MAGIC && (firstMagic < ZSTD_SKIPPABLE_MIN || firstMagic > ZSTD_SKIPPABLE_MAX)) {
		return buffer.toString('utf8');
	}
	const chunks: Buffer[] = [];
	let offset = 0;
	let frames = 0;
	while (offset + 4 <= buffer.length && frames < maxFrames) {
		const magic = buffer.readUInt32LE(offset);
		if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
			if (offset + 8 > buffer.length) { break; }
			const skip = buffer.readUInt32LE(offset + 4);
			offset += 8 + skip;
			continue;
		}
		if (magic !== ZSTD_MAGIC) { break; }
		const frameEnd = findZstdFrameEnd(buffer, offset);
		if (frameEnd === undefined) {
			if (chunks.length === 0) {
				try { return (await zstdDecompressAsync(buffer)).toString('utf8'); } catch { return ''; }
			}
			break;
		}
		try {
			chunks.push(await zstdDecompressAsync(buffer.subarray(offset, frameEnd)));
			frames++;
		} catch {
			if (chunks.length === 0) {
				try { return (await zstdDecompressAsync(buffer)).toString('utf8'); } catch { return ''; }
			}
			break;
		}
		offset = frameEnd;
	}
	return Buffer.concat(chunks).toString('utf8');
}

async function readFilePrefix(filePath: string, maxBytes: number): Promise<Buffer> {
	const fh = await fs.open(filePath, 'r');
	try {
		const buf = Buffer.allocUnsafe(maxBytes);
		const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
		return bytesRead < maxBytes ? buf.subarray(0, bytesRead) : buf;
	} finally {
		await fh.close().catch(() => undefined);
	}
}

interface DshProjCacheRow<T = unknown> {
	val?: T;
}

interface DshProjCacheFile {
	record?: {
		identity?: {
			createdAt?: number;
			cwd?: string;
			origin?: string;
			parentSessionId?: string;
			parentId?: string;
		};
		rows?: {
			turnBoundary?: DshProjCacheRow<{ lastTurn?: number; openTurnStartSeq?: number | null }>;
			title?: DshProjCacheRow<string | { title?: string }>;
			workingDirectory?: DshProjCacheRow<string | { cwd?: string }>;
			subagent?: DshProjCacheRow<{ origin?: string; parentSessionId?: string; parentId?: string }>;
			sessionListMetadata?: DshProjCacheRow<{ origin?: string; parentSessionId?: string; parentId?: string; lastPromptAt?: number }>;
		};
		cwd?: string;
		title?: string;
		createdAt?: number;
		updatedAt?: number;
		updated?: number;
		origin?: string;
		parentSessionId?: string;
		parentId?: string;
	};
}

interface DshEvent {
	type?: string;
	id?: string;
	cwd?: string;
	createdAt?: number;
	origin?: string;
	parentSessionId?: string;
	parentId?: string;
	data?: {
		id?: string;
		title?: string;
		origin?: string;
		parentSessionId?: string;
		parentId?: string;
		source?: { kind?: string };
		content?: AcpContentBlock[];
		message?: {
			id?: string;
			role?: string;
			content?: AcpContentBlock[];
		};
	};
}

interface DshDiscoveredSession extends NativeSession {
	origin?: string;
}

function dshHome(): string {
	return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

export class DshRuntime extends AcpRuntime {
	readonly id = 'dsh';
	readonly name = 'DeepSeek Harness';

	constructor(executable: string, remoteTarget?: CloudHostTarget) {
		super(executable, ['--profile', 'acp'], remoteTarget);
	}

	private async scanRemoteSessions(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<DshDiscoveredSession[]> {
		if (!this.remoteTarget || token.isCancellationRequested) {
			return [];
		}
		const targetCwds: string[] = [];
		if (projectCwd?.trim()) {
			targetCwds.push(normalizeRemoteCwdForCompare(projectCwd, this.remoteTarget.os));
			const realCwd = await resolveRemoteRealpath(this.remoteTarget, projectCwd, token).catch(() => undefined);
			if (realCwd) {
				const realNorm = normalizeRemoteCwdForCompare(realCwd, this.remoteTarget.os);
				if (!targetCwds.includes(realNorm)) {
					targetCwds.push(realNorm);
				}
			}
		}

		const pyDsh = [
			`import json, os, sys`,
			`target_cwds = set(json.loads(sys.argv[1]))`,
			`pdir = os.path.join(os.environ.get("DSH_HOME") or os.path.expanduser("~/.dsh"), "storages", "session_projcache", "sessions")`,
			`if not os.path.isdir(pdir): sys.exit(0)`,
			`def norm(p):`,
			`    p = os.path.normpath((p or "").strip())`,
			`    return p[:-1] if len(p) > 1 and p.endswith("/") else p`,
			`files = []`,
			`for fn in os.listdir(pdir):`,
			`    if not fn.endswith(".json"): continue`,
			nativeId ? `    if fn[:-5] != ${JSON.stringify(nativeId)}: continue` : '',
			`    fp = os.path.join(pdir, fn)`,
			`    try: files.append((os.path.getmtime(fp), fn[:-5], fp))`,
			`    except OSError: pass`,
			`files.sort(key=lambda x: x[0], reverse=True)`,
			`for mtime, sid, fp in files[:200]:`,
			`    try:`,
			`        with open(fp, "r", encoding="utf-8", errors="replace") as f: parsed = json.load(f)`,
			`    except Exception: continue`,
			`    if not isinstance(parsed, dict): continue`,
			`    proj = parsed.get("record") if isinstance(parsed.get("record"), dict) else parsed`,
			`    identity = proj.get("identity") if isinstance(proj.get("identity"), dict) else {}`,
			`    rows = proj.get("rows") if isinstance(proj.get("rows"), dict) else {}`,
			`    wd_val = (rows.get("workingDirectory") or {}).get("val") if isinstance(rows.get("workingDirectory"), dict) else None`,
			`    cwd = (wd_val if isinstance(wd_val, str) else (wd_val.get("cwd") if isinstance(wd_val, dict) else None)) or identity.get("cwd") or proj.get("cwd")`,
			`    if not cwd or not sid: continue`,
			`    if target_cwds and norm(str(cwd)) not in target_cwds: continue`,
			`    t_val = (rows.get("title") or {}).get("val") if isinstance(rows.get("title"), dict) else None`,
			`    title = (t_val if isinstance(t_val, str) else (t_val.get("title") if isinstance(t_val, dict) else None)) or proj.get("title") or ""`,
			`    sub_val = (rows.get("subagent") or {}).get("val") if isinstance(rows.get("subagent"), dict) else {}`,
			`    if not isinstance(sub_val, dict): sub_val = {}`,
			`    lm_val = (rows.get("sessionListMetadata") or {}).get("val") if isinstance(rows.get("sessionListMetadata"), dict) else {}`,
			`    if not isinstance(lm_val, dict): lm_val = {}`,
			`    parent_id = identity.get("parentSessionId") or identity.get("parentId") or sub_val.get("parentSessionId") or sub_val.get("parentId") or lm_val.get("parentSessionId") or lm_val.get("parentId") or proj.get("parentSessionId") or proj.get("parentId")`,
			`    origin = identity.get("origin") or sub_val.get("origin") or lm_val.get("origin") or proj.get("origin") or ("subagent" if parent_id else None)`,
			`    mtime_ms = int(mtime * 1000)`,
			`    created = identity.get("createdAt") or proj.get("createdAt") or mtime_ms`,
			`    updated = max(mtime_ms, lm_val.get("lastPromptAt") or 0, proj.get("updatedAt") or 0, proj.get("updated") or 0) or created`,
			`    print("__AEX_DSH_J__\\t" + json.dumps({"id": sid, "cwd": str(cwd), "title": str(title), "created": created, "updated": updated, "parentId": parent_id, "origin": origin}, ensure_ascii=False))`,
		].join('\n');

		const posixScript = [
			`if command -v python3 >/dev/null 2>&1; then`,
			`  python3 -c ${posixQuote(pyDsh)} ${posixQuote(JSON.stringify(targetCwds))}`,
			`  exit $?`,
			`fi`,
			`pdir="\${DSH_HOME:-$HOME/.dsh}/storages/session_projcache/sessions"`,
			`[ -d "$pdir" ] || exit 0`,
			`for f in "$pdir"/${nativeId ? posixQuote(nativeId + '.json') : '*.json'}; do`,
			`  [ -f "$f" ] || continue`,
			`  m=$(stat -c "%Y" "$f" 2>/dev/null || stat -f "%m" "$f" 2>/dev/null || echo 0)`,
			`  printf '%s\\t%s\\n' "$m" "$f"`,
			`done | sort -rn | head -n 120 | while IFS=$(printf '\\t') read -r m f; do`,
			`  [ -f "$f" ] || continue`,
			`  sz=$(wc -c < "$f" 2>/dev/null || echo 0)`,
			`  [ "$sz" -le 524288 ] || continue`,
			`  b=$(base64 < "$f" | tr -d '\\r\\n')`,
			`  printf '%s\\t%s\\t%s\\n' "$m" "$(basename -- "$f" .json)" "$b"`,
			`done`,
		].join('\n');
		const winScript = [
			`$homeDir = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }`,
			`$pdir = Join-Path $homeDir 'storages\\session_projcache\\sessions'`,
			`if (Test-Path -LiteralPath $pdir) {`,
			`  Get-ChildItem -LiteralPath $pdir -Filter ${psSingleQuote(nativeId ? nativeId + '.json' : '*.json')} -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -le 524288 } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 120 | ForEach-Object {`,
			`    $ms = [int64]([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeMilliseconds()`,
			`    $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($_.FullName))`,
			`    Write-Output ($ms.ToString() + [char]9 + [IO.Path]::GetFileNameWithoutExtension($_.Name) + [char]9 + $b64)`,
			`  }`,
			`}`,
		].join('; ');
		const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 18_000, token }).catch(() => undefined);
		if (!res || res.code !== 0) {
			return [];
		}
		const discovered: DshDiscoveredSession[] = [];
		for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
			if (!rawLine.trim()) { continue; }
			if (rawLine.startsWith('__AEX_DSH_J__\t')) {
				try {
					const row = JSON.parse(rawLine.slice('__AEX_DSH_J__\t'.length)) as {
						id?: string; cwd?: string; title?: string; created?: number; updated?: number; parentId?: string; origin?: string;
					};
					if (!row.id || !row.cwd) { continue; }
					const session: DshDiscoveredSession = {
						id: row.id,
						parentId: row.parentId || undefined,
						readOnly: row.origin === 'subagent' || !!row.parentId,
						cwd: row.cwd,
						label: row.title?.trim() || vscode.l10n.t('DeepSeek Harness {0}', row.id.replace(/^session-/, '').slice(0, 8)),
						created: typeof row.created === 'number' && Number.isFinite(row.created) ? row.created : Date.now(),
						updated: typeof row.updated === 'number' && Number.isFinite(row.updated) ? row.updated : Date.now(),
						provisional: false,
						origin: row.origin ?? (row.parentId ? 'subagent' : undefined),
					};
					this.knownSessions.set(session.id, session);
					discovered.push(session);
				} catch { /* ignore */ }
				continue;
			}
			const parts = rawLine.split('\t');
			if (parts.length < 3) { continue; }
			const rawTs = Number(parts[0]) || 0;
			const mtime = rawTs > 1e11 ? rawTs : (rawTs > 0 ? rawTs * 1000 : Date.now());
			const id = parts[1].trim();
			let parsed: DshProjCacheFile;
			try {
				parsed = JSON.parse(Buffer.from(parts[2].trim(), 'base64').toString('utf8')) as DshProjCacheFile;
			} catch { continue; }
			const proj = parsed.record ?? (parsed as DshProjCacheFile['record']);
			const identity = proj?.identity;
			const rows = proj?.rows;
			const workDirVal = rows?.workingDirectory?.val;
			const titleVal = rows?.title?.val;
			const subagentVal = rows?.subagent?.val;
			const listMetaVal = rows?.sessionListMetadata?.val;
			const cwd = (typeof workDirVal === 'string' ? workDirVal : workDirVal?.cwd) || identity?.cwd || proj?.cwd;
			if (!cwd || !id) { continue; }
			const title = (typeof titleVal === 'string' ? titleVal : titleVal?.title) || proj?.title;
			const created = identity?.createdAt ?? proj?.createdAt ?? mtime;
			const updated = Math.max(mtime, listMetaVal?.lastPromptAt ?? 0, proj?.updatedAt ?? 0, proj?.updated ?? 0) || created;
			const parentId = identity?.parentSessionId ?? identity?.parentId ?? subagentVal?.parentSessionId ?? subagentVal?.parentId ?? listMetaVal?.parentSessionId ?? listMetaVal?.parentId ?? proj?.parentSessionId ?? proj?.parentId;
			const origin = identity?.origin ?? subagentVal?.origin ?? listMetaVal?.origin ?? proj?.origin ?? (parentId ? 'subagent' : undefined);
			const session: DshDiscoveredSession = {
				id,
				parentId,
				readOnly: origin === 'subagent' || !!parentId,
				cwd,
				label: title?.trim() || vscode.l10n.t('DeepSeek Harness {0}', id.replace(/^session-/, '').slice(0, 8)),
				created,
				updated,
				provisional: false,
				origin: origin ?? (parentId ? 'subagent' : undefined),
			};
			this.knownSessions.set(session.id, session);
			discovered.push(session);
		}
		return discovered.sort((a, b) => b.updated - a.updated);
	}

	private async scanSessions(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<DshDiscoveredSession[]> {
		if (this.remoteTarget) {
			return this.scanRemoteSessions(token, projectCwd, nativeId);
		}
		const home = dshHome();
		const projDir = path.join(home, 'storages', 'session_projcache', 'sessions');
		const sessionsRoot = path.join(home, 'sessions');

		const projMap = new Map<string, DshProjCacheFile['record']>();
		try {
			const projEntries = (await fs.readdir(projDir)).filter(name => nativeId ? name === nativeId + '.json' : name.endsWith('.json'));
			const batchSize = 32;
			for (let i = 0; i < projEntries.length; i += batchSize) {
				if (token.isCancellationRequested) { break; }
				await Promise.all(projEntries.slice(i, i + batchSize).map(async name => {
					try {
						const raw = JSON.parse(await fs.readFile(path.join(projDir, name), 'utf8')) as DshProjCacheFile;
						const id = name.slice(0, -'.json'.length);
						projMap.set(id, raw.record ?? (raw as DshProjCacheFile['record']));
					} catch { /* Ignore unreadable cache entry. */ }
				}));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
		}

		const dirLocations = new Map<string, { dir: string; logFile?: string; mtimeMs: number; birthtimeMs: number }>();
		try {
			const workspaces = await fs.readdir(sessionsRoot, { withFileTypes: true });
			for (const ws of workspaces) {
				if (token.isCancellationRequested) { break; }
				if (!ws.isDirectory()) { continue; }
				const wsPath = path.join(sessionsRoot, ws.name);
				let sessionDirs: import('node:fs').Dirent[];
				try { sessionDirs = await fs.readdir(wsPath, { withFileTypes: true }); } catch { continue; }
				for (const entry of sessionDirs) {
					if (!entry.isDirectory() || (nativeId && entry.name !== nativeId)) { continue; }
					const sessionDir = path.join(wsPath, entry.name);
					try {
						const files = await fs.readdir(sessionDir);
						const logName = files.find(f => f.endsWith('.jsonl.zstd')) ?? files.find(f => f.endsWith('.jsonl'));
						const targetPath = logName ? path.join(sessionDir, logName) : sessionDir;
						const stat = await fs.stat(targetPath);
						dirLocations.set(entry.name, {
							dir: sessionDir,
							logFile: logName ? path.join(sessionDir, logName) : undefined,
							mtimeMs: stat.mtimeMs,
							birthtimeMs: stat.birthtimeMs,
						});
					} catch { /* Ignore transient session directory race. */ }
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
		}

		const allIds = new Set<string>([...dirLocations.keys(), ...projMap.keys()]);
		const discovered: DshDiscoveredSession[] = [];
		for (const id of allIds) {
			if (token.isCancellationRequested) { break; }
			const loc = dirLocations.get(id);
			const proj = projMap.get(id);
			if (!loc?.logFile && !proj) { continue; }

			const identity = proj?.identity;
			const rows = proj?.rows;
			const workDirVal = rows?.workingDirectory?.val;
			const titleVal = rows?.title?.val;
			const subagentVal = rows?.subagent?.val;
			const listMetaVal = rows?.sessionListMetadata?.val;

			let cwd = (typeof workDirVal === 'string' ? workDirVal : workDirVal?.cwd) || identity?.cwd || proj?.cwd;
			let title = (typeof titleVal === 'string' ? titleVal : titleVal?.title) || proj?.title;
			let created = identity?.createdAt ?? proj?.createdAt ?? loc?.birthtimeMs ?? Date.now();
			const updated = Math.max(loc?.mtimeMs ?? 0, listMetaVal?.lastPromptAt ?? 0, proj?.updatedAt ?? 0, proj?.updated ?? 0) || created;
			let parentId = identity?.parentSessionId ?? identity?.parentId ?? subagentVal?.parentSessionId ?? subagentVal?.parentId ?? listMetaVal?.parentSessionId ?? listMetaVal?.parentId ?? proj?.parentSessionId ?? proj?.parentId;
			let origin = identity?.origin ?? subagentVal?.origin ?? listMetaVal?.origin ?? proj?.origin ?? (parentId ? 'subagent' : undefined);

			if ((!cwd || !title) && loc?.logFile) {
				try {
					const prefixBuf = await readFilePrefix(loc.logFile, 160 * 1024);
					const decoded = await decodeDshLogBufferAsync(prefixBuf, 8);
					for (const line of decoded.split('\n')) {
						if (!line) { continue; }
						let event: DshEvent;
						try { event = JSON.parse(line) as DshEvent; } catch { continue; }
						if (event.type === 'session') {
							cwd ||= event.cwd;
							created = event.createdAt ?? created;
							origin ||= event.origin ?? event.data?.origin;
							parentId ||= event.parentSessionId ?? event.parentId ?? event.data?.parentSessionId ?? event.data?.parentId;
						} else if (!title && event.type === 'session/title' && event.data?.title) {
							title = event.data.title;
						} else if (!title && event.type === 'user/message' && event.data?.source?.kind === 'user') {
							const userText = (event.data.content ?? []).filter(p => p.type === 'text' && typeof p.text === 'string').map(p => p.text ?? '').join('\n').trim();
							if (userText) { title = userText.split('\n')[0].slice(0, 100); }
						}
					}
				} catch { /* Ignore unreadable log frames. */ }
			}

			if (!cwd) { continue; }
			// ACP capability discovery creates an untitled, zero-turn thread on disk.
			// Keep these out of history. Explicit new sessions already live in the workbench catalog.
			const boundary = rows?.turnBoundary?.val;
			if (!title && !parentId && !listMetaVal?.lastPromptAt && boundary?.lastTurn === 0 && boundary.openTurnStartSeq === null) { continue; }
			const session: DshDiscoveredSession = {
				id,
				parentId,
				readOnly: origin === 'subagent' || !!parentId,
				cwd,
				label: title?.trim() || vscode.l10n.t('DeepSeek Harness {0}', id.replace(/^session-/, '').slice(0, 8)),
				created,
				updated,
				file: loc?.logFile,
				provisional: false,
				origin: origin ?? (parentId ? 'subagent' : undefined),
			};
			this.knownSessions.set(session.id, session);
			discovered.push(session);
		}
		return discovered.sort((a, b) => b.updated - a.updated);
	}

	async list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		const all = await this.scanSessions(token, projectCwd, nativeId);
		return nativeId ? all : all.filter(session => session.origin !== 'subagent' && !session.parentId);
	}

	async children(session: NativeSession, token: vscode.CancellationToken): Promise<NativeSession[]> {
		const all = await this.scanSessions(token);
		return all.filter(item => item.origin === 'subagent' && item.parentId === session.id);
	}

	private async findLogFile(sessionId: string): Promise<string | undefined> {
		const sessionsRoot = path.join(dshHome(), 'sessions');
		try {
			for (const ws of await fs.readdir(sessionsRoot, { withFileTypes: true })) {
				if (!ws.isDirectory()) { continue; }
				const candidateDir = path.join(sessionsRoot, ws.name, sessionId);
				try {
					const files = await fs.readdir(candidateDir);
					const logName = files.find(f => f.endsWith('.jsonl.zstd')) ?? files.find(f => f.endsWith('.jsonl'));
					if (logName) { return path.join(candidateDir, logName); }
				} catch { /* Check next workspace directory. */ }
			}
		} catch { /* Sessions root does not exist yet. */ }
		return undefined;
	}

	async history(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]> {
		if (token.isCancellationRequested || session.unmaterialized || (session.provisional && !session.file)) { return []; }
		let home: string;
		let buffer: Buffer;
		if (this.remoteTarget) {
			const replayed = await this.loadReplayedHistory(session, token).catch(() => [] as HistoryEntry[]);
			if (replayed.length > 0) {
				return replayed;
			}
			const safeId = session.id.replace(/[^A-Za-z0-9._-]/g, '');
			if (!safeId) { return []; }
			const posixScript = `home="\${DSH_HOME:-$HOME/.dsh}"; root="$home/sessions"; for f in "$root"/*/${posixQuote(safeId)}/*.jsonl.zstd "$root"/*/${posixQuote(safeId)}/*.jsonl; do if [ -f "$f" ]; then printf '%s\\n' "$home"; base64 < "$f" | tr -d '\\r\\n'; exit 0; fi; done; exit 2`;
			const winScript = `$h = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }; $root = Join-Path $h 'sessions'; $found = Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | ForEach-Object { $sd = Join-Path $_.FullName ${psSingleQuote(safeId)}; if (Test-Path -LiteralPath $sd) { Get-ChildItem -LiteralPath $sd -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*.jsonl.zstd' -or $_.Name -like '*.jsonl' } } } | Select-Object -First 1; if ($found) { [Console]::Out.WriteLine($h); [Console]::Out.Write([Convert]::ToBase64String([IO.File]::ReadAllBytes($found.FullName))); exit 0 }; exit 2`;
			const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 20_000, token }).catch(() => undefined);
			if (!res || res.code !== 0) { return []; }
			const [root, b64] = res.stdout.toString('utf8').trim().split(/\r?\n/);
			if (!root || !b64) { return []; }
			home = root;
			buffer = Buffer.from(b64, 'base64');
		} else {
			const file = session.file ?? await this.findLogFile(session.id);
			if (!file) { return []; }
			session.file = file;
			home = dshHome();
			try {
				buffer = await fs.readFile(file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
				throw error;
			}
		}
		const text = await decodeDshLogBufferAsync(buffer);
		const entries: HistoryEntry[] = [];
		for (const line of text.split('\n')) {
			if (token.isCancellationRequested) { break; }
			if (!line || (!line.includes('"user/message"') && !line.includes('"assistant/message"'))) { continue; }
			let event: DshEvent;
			try { event = JSON.parse(line) as DshEvent; } catch { continue; }
			if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
				const content = event.data.content ?? event.data.message?.content ?? [];
				const body = content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text ?? '').join('\n').trim();
				const entry: HistoryEntry = { id: event.data.id ?? `user-${entries.length}`, role: 'user', text: body };
				await addDshAttachments(entry, content, home, !!this.remoteTarget);
				if (body || entry.images || entry.files) { entries.push(entry); }
			} else if (event.type === 'assistant/message') {
				const content = event.data?.message?.content ?? event.data?.content ?? [];
				const body = content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text ?? '').join('\n').trim();
				const thinking = content
					.filter(part => (part.type === 'thinking' || part.type === 'reasoning'))
					.map(part => {
						const p = part as AcpContentBlock & { thinking?: string };
						return typeof p.thinking === 'string' ? p.thinking : (typeof p.text === 'string' ? p.text : '');
					})
					.filter(text => text.trim().length > 0);
				if (body || thinking.length) {
					entries.push({ id: event.data?.message?.id ?? event.data?.id ?? `assistant-${entries.length}`, role: 'assistant', text: body, ...(thinking.length ? { thinking } : {}) });
				}
			}
		}
		return entries;
	}

	// DSH owns a writer lock until session/close. Never release it during a turn.
	private readonly busySessions = new Set<NativeSession>();

	private async withSessionLock(session: NativeSession, run: () => Promise<void>): Promise<void> {
		if ([...this.busySessions].some(active => active.id === session.id)) {
			throw new Error(vscode.l10n.t('DeepSeek Harness is still running.'));
		}
		this.busySessions.add(session);
		try { await run(); } finally { this.busySessions.delete(session); }
	}

	override async send(session: NativeSession, text: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<void> {
		return this.withSessionLock(session, () => super.send(session, text, stream, token, options));
	}

	async rename(session: NativeSession, title: string, token: vscode.CancellationToken): Promise<void> {
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (session.unmaterialized) { throw new Error(vscode.l10n.t('This conversation has no native session yet.')); }
		return this.withSessionLock(session, async () => {
			await this.closeSession(session.id);
			await renameDshSession(this.executable, this.remoteTarget, session.id, title, token);
			this.knownSessions.set(session.id, { ...session, label: title });
		});
	}

	async delete(session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		if (session.unmaterialized) { return; }
		if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(session.id)) { throw new Error(vscode.l10n.t('Invalid DeepSeek Harness session ID.')); }
		if (this.remoteTarget) {
			const file = session.file;
			if (!file) {
				await this.closeSession(session.id);
				this.knownSessions.delete(session.id);
				return;
			}
			const normFile = file.replaceAll('\\', '/');
			if (!normFile.includes(`/sessions/${session.id}/`) || !/\.jsonl(?:\.zstd)?$/.test(normFile)) {
				throw new Error(vscode.l10n.t('Cannot locate the DeepSeek Harness conversation file.'));
			}
			await this.closeSession(session.id);
			const posix = [
				`f=${posixQuote(file)}`,
				`[ ! -e "$f" ] && [ ! -L "$f" ] && exit 0`,
				`[ -f "$f" ] && [ ! -L "$f" ] && [ ! -L "\${f%/*}" ] || exit 2`,
				`rm -f -- "$f"`,
			].join('\n');
			const windows = [
				`$ErrorActionPreference = 'Stop'`,
				`$p = ${psSingleQuote(file)}`,
				`if (!(Test-Path -LiteralPath $p)) { exit 0 }`,
				`$f = Get-Item -LiteralPath $p`,
				`if (($f.Attributes -bor $f.Directory.Attributes) -band [IO.FileAttributes]::ReparsePoint) { exit 2 }`,
				`Remove-Item -LiteralPath $f.FullName -Force`,
			].join('; ');
			const result = await execRemoteShell(this.remoteTarget, posix, windows, { token });
			if (result.code !== 0) {
				throw new Error(result.stderr || vscode.l10n.t('Failed to delete the remote DeepSeek Harness session.'));
			}
			this.knownSessions.delete(session.id);
			return;
		}
		const home = dshHome();
		const file = session.file ?? await this.findLogFile(session.id);
		if (!file) {
			await this.closeSession(session.id);
			this.knownSessions.delete(session.id);
			return;
		}
		if (path.basename(path.dirname(file)) !== session.id) {
			throw new Error(vscode.l10n.t('Cannot locate the DeepSeek Harness conversation file.'));
		}
		let fileMissing = false;
		try {
			await verifyNativeHistoryFile(path.join(home, 'sessions'), file, 3);
			const logs = (await fs.readdir(path.dirname(file))).filter(name => /\.jsonl(?:\.zstd)?$/.test(name));
			const prefix = await decodeDshLogBufferAsync(await readFilePrefix(file, 160 * 1024), 1);
			const header: DshEvent = JSON.parse(prefix.split('\n', 1)[0]);
			if (logs.length !== 1 || logs[0] !== path.basename(file) || header.type !== 'session' || header.id !== session.id || header.cwd !== session.cwd) {
				throw new Error(vscode.l10n.t('Cannot identify a unique matching DeepSeek Harness transcript.'));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
				fileMissing = true;
			} else {
				throw error;
			}
		}
		const cache = path.join(home, 'storages', 'session_projcache', 'sessions', `${session.id}.json`);
		let cacheExists = false;
		try {
			await verifyNativeHistoryFile(home, cache, 4);
			cacheExists = true;
			const proj = JSON.parse(await fs.readFile(cache, 'utf8')) as DshProjCacheFile;
			const start = proj.record?.rows?.turnBoundary?.val?.openTurnStartSeq;
			if (!fileMissing && start !== undefined && start !== null) {
				throw new Error(vscode.l10n.t('DeepSeek Harness is still running.'));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
		}
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		await this.closeSession(session.id);
		if (cacheExists) { await fs.unlink(cache).catch((e: NodeJS.ErrnoException) => { if (e?.code !== 'ENOENT') { throw e; } }); }
		if (!fileMissing) { await fs.unlink(file).catch((e: NodeJS.ErrnoException) => { if (e?.code !== 'ENOENT') { throw e; } }); }
		this.knownSessions.delete(session.id);
	}
}

// ---------------------------------------------------------------------------
// Google Antigravity (agy acp)
// ---------------------------------------------------------------------------

interface AgyListResponse {
	sessions?: {
		sessionId: string;
		cwd: string;
		title?: string | null;
		updatedAt?: string | null;
	}[];
	nextCursor?: string | null;
}

function conversationPaths(id: string): string[] {
	return ['conversations/' + id + '.db', 'conversations/' + id + '.pb', 'brain/' + id];
}

export function isLocalCliSession(id: string): boolean {
	if (!/^[\w-]+$/.test(id)) { return false; }
	const root = path.join(os.homedir(), '.gemini');
	// eslint-disable-next-line local/code-no-sync-fs -- The synchronous ACP scope selector must identify the data root before choosing a client for legacy records.
	const exists = (dir: string) => conversationPaths(id).some(file => existsSync(path.join(root, dir, file)));
	return exists('antigravity-cli') && !exists('antigravity');
}

export function readAntigravitySummary(file: string, id: string): AgySummaryRow | undefined {
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		try { db.exec?.('PRAGMA busy_timeout = 3000;'); } catch { /* ignore */ }
		return db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(id) as unknown as AgySummaryRow | undefined;
	} finally { db.close(); }
}

interface AgySummaryRow {
	app_data_dir?: string;
	killed?: number;
	conversation_id: string;
	title: string;
	preview: string;
	last_modified_time: string;
	workspace_uris: string;
	parent_conversation_id: string;
	last_user_input_time: string;
}

export function antigravityAnnotation(current: string, title: string): string {
	const field = /^title\s*:\s*"(?:[^"\\\r\n]|\\.)*"/m;
	const next = 'title:' + JSON.stringify(title);
	if (field.test(current)) { return current.replace(field, () => next); }
	if (/\btitle\s*:/.test(current)) { throw new Error('Unsupported Antigravity title annotation.'); }
	return next + '\n' + current;
}

export class AntigravityRuntime extends AcpRuntime {
	readonly id = 'antigravity';
	readonly name = 'Google Antigravity';
	private cliModelsAttemptedAt = 0;
	private cliModelsLastSucceeded = false;
	private cliModelsPromise: Promise<void> | undefined;

	constructor(executable: string, remoteTarget?: CloudHostTarget) {
		super(executable, key => ['acp', key.startsWith('antigravity-cli:') ? '--app_data_dir=antigravity-cli' : '--app_data_dir=antigravity'], remoteTarget);
	}

	protected override resolveLiveScopeKey(session: NativeSession): string {
		if (!session.appDataDir && !this.remoteTarget && isLocalCliSession(session.id)) {
			session.appDataDir = 'antigravity-cli';
		}
		return session.appDataDir === 'antigravity-cli' ? 'antigravity-cli:' + session.id : SHARED_PURE_SCOPE_KEY;
	}

	private async fetchCliModels(): Promise<void> {
		const cooldownMs = this.cliModelsLastSucceeded ? 60_000 : 30_000;
		if (this.cliModelsAttemptedAt > 0 && Date.now() - this.cliModelsAttemptedAt < cooldownMs) {
			return;
		}
		if (this.cliModelsPromise) {
			return this.cliModelsPromise;
		}
		this.cliModelsPromise = (async () => {
			let succeeded = false;
			try {
				const cliEnv = stripAdeControlEnv(process.env);
				const pathKey = Object.keys(cliEnv).find(k => k.toLowerCase() === 'path') ?? 'PATH';
				const mergedPath = mergeCliPath(cliEnv[pathKey]);
				for (const k of Object.keys(cliEnv)) {
					if (k.toLowerCase() === 'path' && k !== pathKey) {
						delete cliEnv[k];
					}
				}
				cliEnv[pathKey] = mergedPath;
				applyHttpConfigurationToEnv(cliEnv);
				const cts = new vscode.CancellationTokenSource();
				const timeout = setTimeout(() => cts.cancel(), 10_000);
				timeout.unref?.();
				let stdout: string;
				try {
					stdout = await capture(this.executable, ['models'], cts.token, undefined, cliEnv, this.remoteTarget);
				} finally {
					clearTimeout(timeout);
					cts.dispose();
				}
				const parsedCatalog = parseAgyModelsWithEfforts(stdout);
				const parsed = parsedCatalog.models;
				if (parsed.length > 0) {
					for (const [baseId, levels] of Object.entries(parsedCatalog.thinkingLevelsByModel)) {
						this.cachedThinkingLevelsByModel[baseId] = [...levels];
					}
					for (const rawIds of Object.values(parsedCatalog.rawVariantIdsByModel)) {
						for (const rawId of rawIds) {
							this.cachedModelConfigValues.add(rawId);
						}
					}
					const prevDescById = new Map(this.cachedModels.map(m => [m.id, m.description] as const));
					const merged: Array<{ id: string; name: string; description?: string }> = [];
					const seen = new Set<string>();
					for (const item of parsed) {
						if (seen.has(item.id)) {
							continue;
						}
						seen.add(item.id);
						const desc = prevDescById.get(item.id);
						merged.push(desc ? { id: item.id, name: item.name, description: desc } : { id: item.id, name: item.name });
					}
					for (const prev of this.cachedModels) {
						if (!seen.has(prev.id)) {
							seen.add(prev.id);
							merged.push(prev);
						}
					}
					this.cachedModels = merged;
					this.hasReceivedModels = true;
					succeeded = true;
				}
			} catch { /* Non-fatal CLI model listing probe. */ } finally {
				this.cliModelsLastSucceeded = succeeded;
				this.cliModelsAttemptedAt = Date.now();
			}
		})().finally(() => {
			this.cliModelsPromise = undefined;
		});
		return this.cliModelsPromise;
	}

	override async getRuntimeCapabilities(cwd: string, session?: NativeSession): Promise<EngineRuntimeCapabilities> {
		await this.fetchCliModels();
		// Avoid cold-booting `agy acp` during passive capability refresh when CLI models are already known.
		if (this.cachedModels.length === 0 || (!this.cachedDefaultModel && (Boolean(this.client) || Boolean(session?.unmaterialized)))) {
			if (Boolean(session) || Boolean(this.client) || this.cachedModels.length === 0) {
				await this.probeRuntimeCapabilities(cwd, session);
			}
		}
		return this.snapshotRuntimeCapabilities();
	}

	private agyHomes(includeCli = false): string[] {
		const dirs = includeCli ? ['antigravity', 'antigravity-cli'] : ['antigravity'];
		return dirs.map(dir => path.join(os.homedir(), '.gemini', dir));
	}

	private normalizeLocalPathForCompare(rawPath: string): string {
		const resolved = path.resolve(rawPath).replace(/[\\/]+$/, '');
		return (process.platform === 'darwin' || process.platform === 'win32') ? resolved.toLowerCase() : resolved;
	}

	private resolveWorkspaceCwd(rawWorkspaceUris: string, normalizedProjectCwd?: string, direct = false): string {
		const home = os.homedir();
		const homeNorm = this.normalizeLocalPathForCompare(home);
		const parsedPaths: string[] = [];
		try {
			const uris = JSON.parse(rawWorkspaceUris) as unknown;
			if (Array.isArray(uris)) {
				for (const item of uris) {
					if (typeof item !== 'string' || !item.trim()) {
						continue;
					}
					const fsPath = (/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(item) ? vscode.Uri.file(item) : vscode.Uri.parse(item)).fsPath;
					if (fsPath) {
						parsedPaths.push(fsPath);
					}
				}
			}
		} catch { /* Keep fallback below. */ }
		if (parsedPaths.length === 0) {
			return direct ? '' : home;
		}
		if (normalizedProjectCwd) {
			const matched = parsedPaths.find(p => this.normalizeLocalPathForCompare(p) === normalizedProjectCwd)
				?? (direct && parsedPaths.find(p => this.normalizeLocalPathForCompare(p).startsWith(normalizedProjectCwd + path.sep)));
			if (matched) {
				return matched;
			}
		}
		const specific = parsedPaths.find(p => {
			const norm = this.normalizeLocalPathForCompare(p);
			return norm !== homeNorm && norm !== '/tmp' && norm !== '/private/tmp';
		});
		return specific ?? parsedPaths[0];
	}

	private parseTimestamp(value: string | number | null | undefined, fallback: number): number {
		if (value === null || value === undefined) { return fallback; }
		if (typeof value === 'number') {
			if (!Number.isFinite(value) || value <= 0) { return fallback; }
			const ms = value < 1e12 ? value * 1000 : value;
			return ms > 946684800000 ? ms : fallback;
		}
		const trimmed = value.trim();
		if (!trimmed) { return fallback; }
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const num = Number(trimmed);
			const ms = num < 1e12 ? num * 1000 : num;
			return Number.isFinite(ms) && ms > 946684800000 ? ms : fallback;
		}
		const parsed = Date.parse(trimmed);
		return Number.isFinite(parsed) && parsed > 946684800000 ? parsed : fallback;
	}

	private async resolveSqliteExecutable(): Promise<string> {
		return (await findExecutable('sqlite3')) ?? 'sqlite3';
	}

	private async diskSession(home: string, id: string, cwd: string): Promise<NativeSession | undefined> {
		if (!/^[\w-]+$/.test(id)) { return undefined; }
		let stat;
		for (const name of conversationPaths(id)) {
			const entry = await fs.stat(path.join(home, name)).catch(() => undefined);
			if (name.startsWith('brain/') ? entry?.isDirectory() : entry?.isFile()) {
				stat = entry;
				break;
			}
		}
		if (!stat) { return undefined; }
		let updated = stat.mtimeMs;
		let label = '';
		const logs = path.join(home, 'brain', id, '.system_generated', 'logs');
		for (const name of await fs.readdir(logs).catch(() => [])) {
			if (!/^transcript.*\.jsonl$/.test(name)) { continue; }
			const log = path.join(logs, name);
			const transcript = new AntigravityTranscript();
			transcript.append((await readFilePrefix(log, 128 * 1024)).toString('utf8'));
			updated = (await fs.stat(log)).mtimeMs;
			label = transcript.entries.find(entry => entry.role === 'user')?.text.trim().split('\n')[0].slice(0, 100) ?? '';
			if (label) { break; }
		}
		return { id, cwd, label: label || vscode.l10n.t('Antigravity Session {0}', id.slice(0, 8)), created: stat.birthtimeMs, updated, provisional: false };
	}

	private async listFromSqlite(projectCwd?: string, nativeId?: string): Promise<NativeSession[] | undefined> {
		const seen = new Set<string>();
		const result: NativeSession[] = [];
		let sawExistingDb = false;
		let readAnyDb = false;
		const normalizedProjectCwd = projectCwd?.trim() ? this.normalizeLocalPathForCompare(projectCwd) : undefined;
		const query = 'SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, last_user_input_time FROM conversation_summaries WHERE COALESCE(parent_conversation_id, \'\') = \'\' AND COALESCE(killed, 0) = 0 AND COALESCE(step_count, 1) > 0 AND COALESCE(source, \'\') != \'CORTEX_TRAJECTORY_SOURCE_CLI\' AND (COALESCE(project_id, \'\') != \'default-cli-project\' OR COALESCE(title, \'\') != \'\') ORDER BY last_modified_time DESC;';
		for (const home of this.agyHomes(!!nativeId)) {
			const appDataDir = path.basename(home) === 'antigravity-cli' ? 'antigravity-cli' : 'antigravity';
			const dbPath = path.join(home, 'conversation_summaries.db');
			const indexed = await fs.access(dbPath).then(() => true, () => false);
			sawExistingDb ||= indexed;
			try {
				let rows: AgySummaryRow[];
				if (nativeId) {
					const row = indexed ? readAntigravitySummary(dbPath, nativeId) : undefined;
					if (!row) {
						const disk = await this.diskSession(home, nativeId, projectCwd || os.homedir());
						if (disk) {
							disk.appDataDir = appDataDir;
							this.knownSessions.set(nativeId, disk);
							return [disk];
						}
					}
					rows = row ? [row] : [];
				} else if (indexed) {
					const sqlite = process.getBuiltinModule?.('node:sqlite');
					if (sqlite) {
						const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
						try {
							try { db.exec?.('PRAGMA busy_timeout = 3000;'); } catch { /* ignore */ }
							rows = db.prepare(query).all() as unknown as AgySummaryRow[];
						} finally {
							db.close();
						}
					} else {
						const { stdout } = await execFile(await this.resolveSqliteExecutable(), ['-cmd', '.timeout 3000', '-json', dbPath, query], { windowsHide: true, env: stripAdeControlEnv(process.env), timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
						rows = JSON.parse(stdout.trim() || '[]');
					}
				} else { continue; }
				readAnyDb ||= indexed;
				const annotationFiles = new Set(await fs.readdir(path.join(home, 'annotations')).catch(() => []));
				for (const row of rows) {
					if (row.killed || (!nativeId && row.parent_conversation_id) || (row.app_data_dir && row.app_data_dir !== appDataDir)) { continue; }
					if (seen.has(row.conversation_id)) { continue; }
					seen.add(row.conversation_id);
					const cwd = this.resolveWorkspaceCwd(row.workspace_uris, normalizedProjectCwd, !!nativeId) || projectCwd || os.homedir();
					const annotation = annotationFiles.has(row.conversation_id + '.pbtxt')
						? await readAntigravityAnnotationTitle(home, row.conversation_id)
						: undefined;
					const updated = Math.max(
						this.parseTimestamp(row.last_modified_time, this.parseTimestamp(row.last_user_input_time, 0)),
						annotation?.mtimeMs ?? 0,
					);
					const cleanedTitle = (annotation?.title || row.title || row.preview || '').trim();
					const label = cleanedTitle.split('\n')[0].slice(0, 100)
						|| vscode.l10n.t('Antigravity Session {0}', row.conversation_id.slice(0, 8));
					const session: NativeSession = {
						id: row.conversation_id, cwd, label, created: updated, updated, provisional: false,
						...(annotation?.title && { customLabel: true }),
						...(nativeId && { appDataDir }),
						...(row.parent_conversation_id && { parentId: row.parent_conversation_id, readOnly: true }),
					};
					setBoundedMapEntry(this.knownSessions, session.id, session, 512);
					if (nativeId) { return [session]; }
					result.push(session);
				}
			} catch { /* Ignore unreadable index database in one data root. */ }
		}
		if (sawExistingDb && !readAnyDb) {
			return undefined;
		}
		return result.sort((a, b) => b.updated - a.updated);
	}

	private async listRemoteFromSqlite(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[] | undefined> {
		if (!this.remoteTarget || this.remoteTarget.os === 'windows' || token.isCancellationRequested) {
			return undefined;
		}
		const targetCwds: string[] = [];
		if (projectCwd?.trim()) {
			targetCwds.push(normalizeRemoteCwdForCompare(projectCwd, this.remoteTarget.os));
			const realCwd = await resolveRemoteRealpath(this.remoteTarget, projectCwd, token).catch(() => undefined);
			if (realCwd) {
				const realNorm = normalizeRemoteCwdForCompare(realCwd, this.remoteTarget.os);
				if (!targetCwds.includes(realNorm)) {
					targetCwds.push(realNorm);
				}
			}
		}
		const pyAgy = [
			`import json, os, sqlite3, sys, urllib.parse`,
			`target_cwds = set(json.loads(sys.argv[1]))`,
			`native_id = ${JSON.stringify(nativeId ?? '')}`,
			`homes = [os.path.expanduser("~/.gemini/antigravity")]`,
			`if native_id: homes.append(os.path.expanduser("~/.gemini/antigravity-cli"))`,
			`home_dir = os.path.expanduser("~")`,
			`def norm(p):`,
			`    p = os.path.normpath((p or "").strip())`,
			`    return p[:-1] if len(p) > 1 and p.endswith("/") else p`,
			`home_norm = norm(home_dir)`,
			`def uri_to_path(raw):`,
			`    if not isinstance(raw, str) or not raw: return ""`,
			`    if raw.startswith("file://"):`,
			`        return urllib.parse.unquote(urllib.parse.urlparse(raw).path)`,
			`    return raw`,
			`seen = set(); out = []`,
			`for home in homes:`,
			`    db = os.path.join(home, "conversation_summaries.db")`,
			`    if not os.path.isfile(db): continue`,
			`    try:`,
			`        con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=3.0)`,
			`        cur = con.cursor()`,
			`        cur.row_factory = sqlite3.Row`,
			`        if native_id: rows = cur.execute("SELECT * FROM conversation_summaries WHERE conversation_id = ?", (native_id,)).fetchall()`,
			`        else: rows = cur.execute("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, last_user_input_time FROM conversation_summaries WHERE COALESCE(parent_conversation_id, '') = '' AND COALESCE(killed, 0) = 0 AND COALESCE(step_count, 1) > 0 AND COALESCE(source, '') != 'CORTEX_TRAJECTORY_SOURCE_CLI' AND (COALESCE(project_id, '') != 'default-cli-project' OR COALESCE(title, '') != '') ORDER BY last_modified_time DESC").fetchall()`,
			`        con.close()`,
			`    except Exception: continue`,
			`    for row in rows:`,
			`        r = dict(row)`,
			`        if (not native_id and r.get("parent_conversation_id")) or r.get("killed") or (r.get("app_data_dir") and r["app_data_dir"] != os.path.basename(home)): continue`,
			`        cid, title, preview, lmt, wuris, luit = (r.get(k) for k in ("conversation_id","title","preview","last_modified_time","workspace_uris","last_user_input_time"))`,
			`        if not cid or cid in seen: continue`,
			`        paths = []`,
			`        try:`,
			`            arr = json.loads(wuris or "[]")`,
			`            if isinstance(arr, list):`,
			`                paths = [p for p in (uri_to_path(u) for u in arr) if p]`,
			`        except Exception: pass`,
			`        cwd = ""`,
			`        if target_cwds:`,
			`            for p in paths:`,
			`                if norm(p) in target_cwds or (native_id and any(norm(p).startswith(root.rstrip("/") + "/") for root in target_cwds)):`,
			`                    cwd = p; break`,
			`            if not cwd and native_id: cwd = paths[0] if paths else ${JSON.stringify(projectCwd || '')} or home_dir`,
			`            if not cwd: continue`,
			`        else:`,
			`            for p in paths:`,
			`                np = norm(p)`,
			`                if np not in (home_norm, "/tmp", "/private/tmp"):`,
			`                    cwd = p; break`,
			`            if not cwd: cwd = paths[0] if paths else home_dir`,
			`        seen.add(cid)`,
			`        out.append({"parentId": r.get("parent_conversation_id"), "appDataDir": os.path.basename(home), "id": str(cid), "cwd": cwd, "title": str(title or ""), "preview": str(preview or ""), "lmt": str(lmt or ""), "luit": str(luit or "")})`,
			`        if len(out) >= 200: break`,
			`print(json.dumps(out, ensure_ascii=False))`,
		].join('\n');
		const res = await execRemoteShell(
			this.remoteTarget,
			`if command -v python3 >/dev/null 2>&1; then python3 -c ${posixQuote(pyAgy)} ${posixQuote(JSON.stringify(targetCwds))}; else exit 127; fi`,
			'',
			{ timeoutMs: 8_000, token },
		).catch(() => undefined);
		if (!res || res.code !== 0) {
			return undefined;
		}
		try {
			const rows = JSON.parse(res.stdout.toString('utf8').trim() || '[]') as Array<{
				id?: string; cwd?: string; title?: string; preview?: string; lmt?: string; luit?: string; parentId?: string; appDataDir: NativeSession['appDataDir'];
			}>;
			return rows.filter(r => r.id && r.cwd).map(row => {
				const updated = this.parseTimestamp(row.lmt, this.parseTimestamp(row.luit, 0));
				const cleanedTitle = (row.title || row.preview || '').trim();
				const label = cleanedTitle.split('\n')[0].slice(0, 100)
					|| vscode.l10n.t('Antigravity Session {0}', row.id!.slice(0, 8));
				const session: NativeSession = { id: row.id!, cwd: row.cwd!, label, created: updated, updated, provisional: false, ...(nativeId && { appDataDir: row.appDataDir }), ...(row.parentId && { parentId: row.parentId, readOnly: true }) };
				this.knownSessions.set(session.id, session);
				return session;
			});
		} catch {
			return undefined;
		}
	}

	async list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		if (token.isCancellationRequested) { return []; }
		const indexed = this.remoteTarget
			? await this.listRemoteFromSqlite(token, projectCwd, nativeId)
			: await this.listFromSqlite(projectCwd, nativeId);
		if (indexed !== undefined) { return indexed; }

		// Hosts without a readable SQLite index (including Windows SSH) expose paginated ACP lists.
		const ide = await this.listFromAcp(token, nativeId);
		if (!nativeId || ide.length || token.isCancellationRequested) { return ide; }
		return this.listFromAcp(token, nativeId, 'antigravity-cli');
	}

	private async listFromAcp(token: vscode.CancellationToken, nativeId?: string, appDataDir: NativeSession['appDataDir'] = 'antigravity'): Promise<NativeSession[]> {
		const scopeKey = appDataDir === 'antigravity-cli' ? 'antigravity-cli:' + nativeId : SHARED_PURE_SCOPE_KEY;
		try {
			const client = await withTimeout(this.ensureClient(scopeKey), 6000);
			if (this.agentCapabilities?.sessionCapabilities?.list) {
				const sessions: NativeSession[] = [];
				const seenCursors = new Set<string>();
				let cursor: string | undefined;
				do {
					if (token.isCancellationRequested) { break; }
					const page = await client.request<AcpListResponse>('session/list', cursor ? { cursor } : {});
					for (const item of page.sessions ?? []) {
						if (nativeId && (item.sessionId !== nativeId || !item.cwd)) { continue; }
						const updated = this.parseTimestamp(item.updatedAt, Date.now());
						const entry: NativeSession = {
							...(nativeId && { appDataDir }),
							id: item.sessionId,
							cwd: item.cwd || (this.remoteTarget?.remoteHome || os.homedir()),
							label: item.title?.trim() || vscode.l10n.t('Antigravity Session {0}', item.sessionId.slice(0, 8)),
							created: updated,
							updated,
							provisional: false,
						};
						this.knownSessions.set(entry.id, entry);
						if (nativeId) { return [entry]; }
						sessions.push(entry);
					}
					const next = page.nextCursor ?? undefined;
					if (!next || seenCursors.has(next)) { break; }
					seenCursors.add(next);
					cursor = next;
				} while (cursor);
				if (!nativeId) { return sessions; }
			}
		} catch { /* The host may not support ACP listing. */ }
		if (scopeKey !== SHARED_PURE_SCOPE_KEY) { await this.resetClient(scopeKey); }
		return [];
	}

	async history(session: NativeSession, token: vscode.CancellationToken, open?: OpenHistory): Promise<HistoryEntry[]> {
		if (token.isCancellationRequested) { return []; }
		if (this.remoteTarget) {
			if (session.provisional || session.unmaterialized) { return []; }
			return this.loadReplayedHistory(session, token).catch(() => []);
		}
		if (open) {
			// A draft acquires its native id and transcript only after its first send.
			open.readChanges = () => this.localHistory(session, open);
		}
		if (session.unmaterialized) { return []; }
		const entries = await this.localHistory(session, open);
		if (entries) { return entries; }
		if (session.provisional) { return []; }
		return this.loadReplayedHistory(session, token).catch(() => []);
	}

	private async localHistory(session: NativeSession, open?: OpenHistory): Promise<HistoryEntry[] | undefined> {
		if (session.unmaterialized) { return; }
		for (const home of this.agyHomes(true)) {
			if (session.appDataDir && path.basename(home) !== session.appDataDir) { continue; }
			const logsDir = path.join(home, 'brain', session.id, '.system_generated', 'logs');
			for (const filename of ['transcript_full.jsonl', 'transcript.jsonl']) {
				const file = path.join(logsDir, filename);
				const transcript = new AntigravityTranscript(open ? session.id : undefined);
				const read = async () => {
					const changes = await transcript.read(file);
					if (open) { open.progress = transcript.progress; }
					return changes;
				};
				try { await read(); } catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
					continue;
				}
				if (open) { open.readChanges = read; }
				if (transcript.lastModel) {
					const selected = foldAntigravityModelVariant(transcript.lastModel);
					session.lastModel = selected.id;
					session.lastThinking = selected.thinkingLevel;
				}
				return transcript.entries;
			}
		}
		return undefined;
	}

	async rename(session: NativeSession, title: string, token: vscode.CancellationToken): Promise<void> {
		if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session.id)) {
			throw new Error(vscode.l10n.t('Antigravity requires the full conversation ID for renaming.'));
		}
		const files = vscode.workspace.fs;
		const host = this.remoteTarget;
		if (host && !host.remoteHome) { throw new Error(vscode.l10n.t('The remote home directory is unavailable.')); }
		const base = host?.remoteHome
			? vscode.Uri.from({ scheme: 'aexus-ssh', authority: host.authority, path: host.remoteHome.replace(/\\/g, '/').replace(/^([a-z]:)/i, '/$1') })
			: vscode.Uri.file(os.homedir());
		for (const source of ['antigravity', 'antigravity-cli']) {
			if (session.appDataDir && session.appDataDir !== source) { continue; }
			const root = vscode.Uri.joinPath(base, '.gemini', source);
			let found = false;
			for (const name of conversationPaths(session.id)) {
				try {
					const stat = await files.stat(vscode.Uri.joinPath(root, name));
					if (stat.type === (name.startsWith('brain/') ? vscode.FileType.Directory : vscode.FileType.File)) {
						found = true;
						break;
					}
				} catch (error) {
					if ((error as vscode.FileSystemError).code !== 'FileNotFound') { throw error; }
				}
			}
			if (!found) { continue; }

			// The summary DB is regenerated on load. The native user title lives
			// in the per-conversation annotation alongside optional view metadata.
			const dir = vscode.Uri.joinPath(root, 'annotations');
			const file = vscode.Uri.joinPath(dir, session.id + '.pbtxt');
			const read = async () => {
				try { return Buffer.from(await files.readFile(file)).toString('utf8'); }
				catch (error) {
					if ((error as vscode.FileSystemError).code === 'FileNotFound') { return undefined; }
					throw error;
				}
			};
			const write = async (value: string) => {
				const temp = vscode.Uri.joinPath(dir, randomUUID() + '.tmp');
				await files.writeFile(temp, Buffer.from(value));
				try { await files.rename(temp, file, { overwrite: true }); }
				catch (error) { await files.delete(temp).then(undefined, () => undefined); throw error; }
			};
			const previous = await read();
			const updated = antigravityAnnotation(previous ?? '', title);
			if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
			await files.createDirectory(dir);
			await write(updated);
			session.label = title;
			session.customLabel = true;
			const known = this.knownSessions.get(session.id);
			if (known) {
				known.label = title;
				known.customLabel = true;
			}
			return;
		}
		throw new Error(vscode.l10n.t('Cannot locate the original Antigravity conversation.'));
	}

	private async deleteViaLiveHub(sessionId: string): Promise<'deleted' | 'not_found' | 'unavailable'> {
		if (this.remoteTarget) {
			return 'unavailable';
		}
		const daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
		let files: string[];
		try {
			files = (await fs.readdir(daemonDir)).filter(name => /^hub_\d+\.json$/.test(name));
		} catch {
			return 'unavailable';
		}
		const stats = await Promise.all(files.map(async name => {
			const full = path.join(daemonDir, name);
			try {
				const st = await fs.stat(full);
				return { full, mtimeMs: st.mtimeMs };
			} catch {
				return undefined;
			}
		}));
		const candidates = stats
			.filter((item): item is { full: string; mtimeMs: number } => Boolean(item))
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const candidate of candidates) {
			let parsed: { pid?: unknown; httpPort?: unknown; csrfToken?: unknown; csrf_token?: unknown };
			try {
				parsed = JSON.parse(await fs.readFile(candidate.full, 'utf8'));
			} catch {
				continue;
			}
			const pid = typeof parsed.pid === 'number' ? parsed.pid : 0;
			const port = typeof parsed.httpPort === 'number' ? parsed.httpPort : 0;
			const csrf = typeof parsed.csrfToken === 'string' ? parsed.csrfToken : typeof parsed.csrf_token === 'string' ? parsed.csrf_token : '';
			if (!pid || !port || !csrf) {
				continue;
			}
			try {
				process.kill(pid, 0);
			} catch {
				continue;
			}
			const result = await new Promise<'deleted' | 'not_found' | 'unavailable'>(resolve => {
				const payload = JSON.stringify({ conversationId: sessionId });
				let settled = false;
				const finish = (status: 'deleted' | 'not_found' | 'unavailable') => {
					if (!settled) {
						settled = true;
						resolve(status);
					}
				};
				const req = http.request({
					hostname: '127.0.0.1',
					port,
					path: '/product.v1.ConversationService/DeleteConversation',
					method: 'POST',
					timeout: 4000,
					headers: {
						'Content-Type': 'application/json',
						'Content-Length': Buffer.byteLength(payload),
						'Connect-Protocol-Version': '1',
						'x-antigravity-csrf-token': csrf,
					},
				}, res => {
					let body = '';
					res.setEncoding('utf8');
					res.on('data', chunk => { if (body.length < 4096) { body += chunk; } });
					res.on('end', () => {
						if (res.statusCode === 200) {
							finish('deleted');
						} else if (res.statusCode === 404 || /"code"\s*:\s*"not_found"/i.test(body)) {
							finish('not_found');
						} else {
							finish('unavailable');
						}
					});
				});
				req.on('timeout', () => { req.destroy(); finish('unavailable'); });
				req.on('error', () => finish('unavailable'));
				req.end(payload);
			});
			if (result === 'deleted' || result === 'not_found') {
				return result;
			}
		}
		return 'unavailable';
	}

	async delete(session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		if (!session.unmaterialized) {
			if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session.id)) {
				throw new Error(vscode.l10n.t('Antigravity requires the full conversation ID for deletion.'));
			}
			await this.closeSession(session.id);
			const hubResult = await this.deleteViaLiveHub(session.id);
			if (hubResult === 'deleted' || hubResult === 'not_found') {
				this.knownSessions.delete(session.id);
				return;
			}
			let dataDir = 'antigravity';
			let preview: string | undefined;
			let firstNotFound: unknown;
			let allNotFound = true;
			for (const source of ['antigravity', 'antigravity-cli'] as const) {
				try {
					preview = await capture(this.executable, ['--app_data_dir=' + source, 'conversations', 'clean', '--dry-run', session.id], token, undefined, undefined, this.remoteTarget);
					dataDir = source;
					allNotFound = false;
					break;
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					if (/not found/i.test(msg)) {
						firstNotFound ??= error;
						continue;
					}
					allNotFound = false;
					throw firstNotFound ?? error;
				}
			}
			if (preview === undefined) {
				if (allNotFound) {
					// Conversation was already removed externally; allow record cleanup to proceed.
					this.knownSessions.delete(session.id);
					return;
				}
				throw firstNotFound ?? new Error(vscode.l10n.t('Antigravity could not isolate this conversation for deletion.'));
			}
			if (/Skipp(?:ed|ing)\s+\d+\s+active conversation\(s\)/i.test(preview) || /currently open in another process/i.test(preview)) {
				throw new Error(vscode.l10n.t('This Antigravity conversation is currently open in another process. Close it there and try again.'));
			}
			const withSubagents = /Matched 1 main conversation\(s\) and (\d+) subagent\(s\)/.exec(preview);
			const expectedCount = withSubagents
				? (new RegExp(`^\\s*${session.id}\\b`, 'm').test(preview) ? 1 + Number(withSubagents[1]) : 0)
				: (preview.includes(session.id) && /Matched 1 conversation\(s\)/.test(preview) ? 1 : 0);
			if (expectedCount < 1) {
				throw new Error(vscode.l10n.t('Antigravity could not isolate this conversation for deletion.'));
			}
			const output = await capture(this.executable, ['--app_data_dir=' + dataDir, 'conversations', 'clean', '--yes', session.id], token, undefined, undefined, this.remoteTarget);
			if (/Skipped \d+ conversation\(s\) that became active before deletion/i.test(output)) {
				throw new Error(vscode.l10n.t('This Antigravity conversation is currently open in another process. Close it there and try again.'));
			}
			if (!new RegExp(`Deleted ${expectedCount} conversation\\(s\\)`).test(output) || /\b[1-9]\d*\s+conversation\(s\)\s+failed/i.test(output)) {
				throw new Error(vscode.l10n.t('Antigravity did not confirm deletion of this conversation.'));
			}
		}
		this.knownSessions.delete(session.id);
	}
}

// Re-alias internal page interface name used above for strict typing
type AcpListResponse = AgyListResponse;

// ---------------------------------------------------------------------------
// Cline (cline --acp)
// ---------------------------------------------------------------------------

interface ClineProvidersFile {
	lastUsedProvider?: string;
	providers?: Record<string, {
		settings?: {
			provider?: string;
			apiKey?: string;
			model?: string;
		};
	}>;
}

interface ClineHistoryItem {
	sessionId: string;
	cwd?: string;
	workspaceRoot?: string;
	startedAt?: string;
	updatedAt?: string;
	endedAt?: string;
	isSubagent?: boolean;
	parentSessionId?: string;
	prompt?: string;
	messagesPath?: string;
	metadata?: {
		title?: string;
		parentSessionId?: string;
	};
}

interface ClineStoredMessage {
	role?: string;
	content?: string | AcpContentBlock[];
}

function unwrapClineUserInput(raw: string): string {
	const match = raw.match(/<user_input[^>]*>([\s\S]*?)<\/user_input>/);
	if (match) {
		return match[1].trim();
	}
	return raw.replace(/<environment_details>[\s\S]*?<\/environment_details>/g, '').trim();
}

export class ClineRuntime extends AcpRuntime {
	readonly id = 'cline';
	readonly name = 'Cline';

	constructor(executable: string, remoteTarget?: CloudHostTarget) {
		super(executable, ['--acp'], remoteTarget);
	}

	private clineDataDir(): string {
		const clineHome = process.env.CLINE_DIR?.trim() || path.join(os.homedir(), '.cline');
		return path.join(clineHome, 'data');
	}

	protected override async buildSpawnEnv(): Promise<NodeJS.ProcessEnv | undefined> {
		try {
			let raw: string | undefined;
			if (this.remoteTarget) {
				const remoteHome = this.remoteTarget.remoteHome;
				if (!remoteHome) {
					return undefined;
				}
				const providersPath = joinRemotePath(this.remoteTarget.os, remoteHome, '.cline', 'data', 'settings', 'providers.json');
				raw = await readRemoteTextFile(this.remoteTarget, providersPath);
			} else {
				raw = await fs.readFile(path.join(this.clineDataDir(), 'settings', 'providers.json'), 'utf8');
			}
			if (!raw) {
				return undefined;
			}
			const parsed = JSON.parse(raw) as ClineProvidersFile;
			const providerId = parsed.lastUsedProvider?.trim();
			if (!providerId || ['cline', 'cline-pass', 'openai-codex'].includes(providerId)) {
				return undefined;
			}
			const settings = parsed.providers?.[providerId]?.settings;
			if (!settings?.apiKey?.trim()) {
				return undefined;
			}
			const env: NodeJS.ProcessEnv = this.remoteTarget
				? {
					CLINE_PROVIDER: settings.provider?.trim() || providerId,
					CLINE_API_KEY: settings.apiKey,
				}
				: {
					...process.env,
					CLINE_PROVIDER: settings.provider?.trim() || providerId,
					CLINE_API_KEY: settings.apiKey,
				};
			if (settings.model?.trim()) {
				env.CLINE_MODEL = settings.model.trim();
			}
			return env;
		} catch {
			return undefined;
		}
	}

	override async create(cwd: string): Promise<NativeSession> {
		const session = await super.create(cwd);
		session.provisional = true;
		return session;
	}

	private async fetchHistoryItems(token: vscode.CancellationToken, nativeId?: string): Promise<ClineHistoryItem[]> {
		const output = await withTimeout(capture(this.executable, ['history', '--json', '--limit', nativeId ? '2147483647' : '500'], token, undefined, undefined, this.remoteTarget), 12000);
		const parsed = readJsonOutput<ClineHistoryItem[] | { sessions?: ClineHistoryItem[]; items?: ClineHistoryItem[] }>(output);
		return Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.items ?? []);
	}

	private toNativeSession(item: ClineHistoryItem): NativeSession {
		const created = item.startedAt ? Date.parse(item.startedAt) : Date.now();
		const updated = (item.updatedAt ? Date.parse(item.updatedAt) : undefined) || (item.endedAt ? Date.parse(item.endedAt) : undefined) || created;
		const parentId = item.parentSessionId ?? item.metadata?.parentSessionId;
		const cleanedPrompt = unwrapClineUserInput(item.prompt ?? '').trim();
		const rawTitle = item.metadata?.title?.trim() || cleanedPrompt.split('\n')[0].slice(0, 100);
		const fallbackCwd = this.remoteTarget
			? (this.remoteTarget.remoteHome || (this.remoteTarget.os === 'windows' ? 'C:\\' : '/'))
			: os.homedir();
		const fallbackFile = this.remoteTarget
			? (this.remoteTarget.remoteHome
				? joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.cline', 'data', 'sessions', item.sessionId, `${item.sessionId}.messages.json`)
				: undefined)
			: path.join(this.clineDataDir(), 'sessions', item.sessionId, `${item.sessionId}.messages.json`);
		const session: NativeSession = {
			id: item.sessionId,
			parentId,
			readOnly: !!item.isSubagent || !!parentId,
			cwd: item.cwd || item.workspaceRoot || fallbackCwd,
			label: rawTitle || vscode.l10n.t('Cline Session {0}', item.sessionId.slice(0, 8)),
			created: Number.isFinite(created) ? created : Date.now(),
			updated: Number.isFinite(updated) ? updated : Date.now(),
			file: item.messagesPath || fallbackFile,
			provisional: false,
		};
		this.knownSessions.set(session.id, session);
		return session;
	}

	async list(token: vscode.CancellationToken, _projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		const items = await this.fetchHistoryItems(token, nativeId);
		return items.filter(item => !item.isSubagent && (!nativeId || item.sessionId === nativeId)).map(item => this.toNativeSession(item));
	}

	async children(session: NativeSession, token: vscode.CancellationToken): Promise<NativeSession[]> {
		const items = await this.fetchHistoryItems(token);
		return items.filter(item => (item.parentSessionId ?? item.metadata?.parentSessionId) === session.id).map(item => this.toNativeSession(item));
	}

	async history(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]> {
		if (token.isCancellationRequested || session.unmaterialized || (session.provisional && !session.file)) { return []; }
		let raw: string | undefined;
		if (this.remoteTarget) {
			const remoteFile = session.file ?? (this.remoteTarget.remoteHome
				? joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.cline', 'data', 'sessions', session.id, `${session.id}.messages.json`)
				: undefined);
			if (remoteFile) {
				raw = await readRemoteFileCached(this.remoteTarget, remoteFile, { timeoutMs: 20_000, token });
			}
			if (!raw) {
				return this.loadReplayedHistory(session, token).catch(() => []);
			}
		} else {
			const file = session.file ?? path.join(this.clineDataDir(), 'sessions', session.id, `${session.id}.messages.json`);
			try {
				raw = await fs.readFile(file, 'utf8');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
				throw error;
			}
		}
		const parsed = JSON.parse(raw) as ClineStoredMessage[] | { messages?: ClineStoredMessage[] };
		const messages = Array.isArray(parsed) ? parsed : (parsed.messages ?? []);
		const entries: HistoryEntry[] = [];
		for (const msg of messages) {
			if (msg.role !== 'user' && msg.role !== 'assistant') { continue; }
			if (msg.role === 'user') {
				const parts = Array.isArray(msg.content) ? msg.content : [];
				const texts = parts.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []);
				const tagged = texts.filter(value => /<user_input[^>]*>/.test(value));
				if (!tagged.length && parts.some(part => part.type === 'tool_result')) { continue; }
				const text = tagged.length
					? tagged.map(unwrapClineUserInput).join('\n')
					: unwrapClineUserInput(typeof msg.content === 'string' ? msg.content : texts.join('\n'));
				const entry: HistoryEntry = { id: `msg-${entries.length}`, role: 'user', text };
				addAcpAttachments(entry, parts);
				if (text || entry.images || entry.files) { entries.push(entry); }
			} else {
				const parts = Array.isArray(msg.content) ? msg.content : [];
				const text = typeof msg.content === 'string'
					? msg.content.trim()
					: parts.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text ?? '').join('\n').trim();
				const thinking = parts
					.filter(part => part.type === 'thinking' || part.type === 'reasoning')
					.map(part => {
						const p = part as AcpContentBlock & { thinking?: string };
						return typeof p.thinking === 'string' ? p.thinking : (typeof p.text === 'string' ? p.text : '');
					})
					.filter(value => value.trim().length > 0);
				if (text || thinking.length) {
					entries.push({ id: `msg-${entries.length}`, role: 'assistant', text, ...(thinking.length ? { thinking } : {}) });
				}
			}
		}
		return entries;
	}

	async rename(session: NativeSession, title: string, token: vscode.CancellationToken): Promise<void> {
		if (session.unmaterialized) { throw new Error(vscode.l10n.t('This conversation has no native session yet.')); }
		await capture(this.executable, ['history', 'update', '--session-id', session.id, `--title=${title}`], token, undefined, undefined, this.remoteTarget);
		const saved = (await this.fetchHistoryItems(token, session.id)).find(item => item.sessionId === session.id);
		if (!saved || saved.metadata?.title !== title) {
			throw new Error(vscode.l10n.t('{0} did not save the conversation title.', this.name));
		}
		this.toNativeSession(saved);
	}

	async delete(session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		if (!session.unmaterialized) {
			if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(session.id)) { throw new Error(vscode.l10n.t('Invalid Cline session ID.')); }
			await this.closeSession(session.id);
			await capture(this.executable, ['history', 'delete', '--session-id', session.id], token, undefined, undefined, this.remoteTarget);
		}
		this.knownSessions.delete(session.id);
	}
}
