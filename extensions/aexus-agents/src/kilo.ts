/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import * as vscode from 'vscode';
import { addHistoryAttachment } from './acpHistory';
import {
	buildRemotePersistentPrefix,
	CloudHostTarget,
	execRemoteShell,
	normalizeRemoteCwdForCompare,
	openRemotePortForward,
	posixQuote,
	RemotePortForwardHandle,
	remotePathToFileUrl,
	resolveRemoteRealpath,
	terminateRemotePersistentSession,
	terminateRemotePersistentSessionsByPrefix,
} from './cloudTransport';
import { AgentChildIdentity, SHARED_PURE_SCOPE_KEY } from './agentEnvIsolation';
import { IdleSlotReaper, setBoundedMapEntry } from './lruCache';
import { clampThinkingLevelForModel, resolveSupportedThinkingLevelsForModel, sortThinkingLevels } from './capabilities';
import { sanitizeSensitiveErrorText } from './engineAdapterHelpers';
import { capture, createTurnInterimUsageTracker, createTurnWorkReporter, EngineAttachment, EngineRuntime, EngineRuntimeCapabilities, EngineSendOptions, EngineTurnTokenUsage, emitThinkingProgress, getConfiguredEngineTurnTimeoutMs, HistoryEntry, isAutonomousModeEnabled, NativeSession, prepareAgentChildEnv, prepareRemoteAgentChildEnv, raceWithCancellation, readJsonOutput, shouldPreserveSessionId, spawnEngine, stopEngine, stopEngineWithFallback, withTimeout } from './runtime';
import { createMultiStepTurnUsageAccumulator, normalizeProviderTokenUsage } from './usageTracker';

interface KiloSession { id: string; parentID?: string; directory: string; title: string; time?: { created: number; updated: number }; created?: number; updated?: number; share?: { url?: string } }
interface KiloSessionListItem { id: string; parentId?: string; directory: string; title: string; created: number; updated: number }
interface KiloPart { id: string; type: string; text?: string; synthetic?: boolean; mime?: string; url?: string; source?: { path?: string }; sessionID?: string; messageID?: string; tool?: string; cost?: number; tokens?: KiloTokens; state?: { status?: string; title?: string } }
interface KiloErrorPayload {
	name?: string;
	message?: string;
	data?: {
		message?: string;
		responseBody?: string;
	};
}
interface KiloMessage { info: { id: string; role: string; tokens?: KiloTokens; cost?: number; modelID?: string; providerID?: string; error?: KiloErrorPayload }; parts: KiloPart[] }
interface KiloModelInfo { id: string; name: string; description?: string }
interface KiloModeInfo { id: string; name: string; description?: string }
interface KiloCommandInfo { name: string; description?: string }
interface KiloModelSelection { providerID: string; modelID: string }

function historyEntries(messages: KiloMessage[]): HistoryEntry[] {
	return messages.flatMap(({ info, parts }): HistoryEntry[] => {
		if (info.role !== 'user' && info.role !== 'assistant') { return []; }
		// OpenCode adds synthetic Read calls and file contents alongside the original file part.
		const hasFiles = info.role === 'user' && parts.some(part => part.type === 'file');
		const text = parts.filter(part => part.type === 'text' && !(hasFiles && part.synthetic)).map(part => part.text ?? '').join('\n');
		const thinking = info.role === 'assistant'
			? parts.filter(part => part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()).map(part => part.text!)
			: [];
		const entry: HistoryEntry = { id: info.id, role: info.role, text, ...(thinking.length ? { thinking } : {}) };
		if (hasFiles) {
			for (const part of parts) {
				if (part.type !== 'file') { continue; }
				const uri = part.url?.startsWith('data:') && !part.url.startsWith('data:image/') ? part.source?.path : part.url ?? part.source?.path;
				addHistoryAttachment(entry, uri, part.mime);
			}
		}
		return [entry];
	});
}

export function extractKiloMessageErrorText(error: KiloErrorPayload | undefined, fallback: string): string {
	if (!error) {
		return fallback;
	}
	const raw = error.data?.message?.trim()
		|| error.message?.trim()
		|| error.data?.responseBody?.trim()
		|| error.name?.trim()
		|| '';
	const sanitized = sanitizeSensitiveErrorText(raw);
	return sanitized || fallback;
}

export function parseKiloCliModelsOutput(output: string): KiloModelInfo[] {
	const cleaned = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
	const models: KiloModelInfo[] = [];
	const seen = new Set<string>();
	for (const rawLine of cleaned.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || /^(?:info|warn|error|fetching|available|provider)\b/i.test(line)) {
			continue;
		}
		const match = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._:@\[\]-]+)(?:\s+(.+))?$/.exec(line);
		if (!match) {
			continue;
		}
		const providerID = match[1].trim();
		const modelID = match[2].trim();
		const id = `${providerID}/${modelID}`;
		if (!providerID || !modelID || seen.has(id)) {
			continue;
		}
		seen.add(id);
		const label = match[3]?.trim() || modelID;
		models.push({ id, name: label });
	}
	return models;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function tableCell(value: string): string {
	return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function loopbackHttpJsonRequest(
	url: URL,
	init: {
		readonly method: string;
		readonly headers: Record<string, string>;
		readonly body?: string;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly status: number; readonly ok: boolean; readonly bodyText: string }> {
	return new Promise((resolve, reject) => {
		if (init.signal?.aborted) {
			reject(init.signal.reason ?? new Error('Aborted'));
			return;
		}
		let settled = false;
		const payloadBuf = init.body !== undefined ? Buffer.from(init.body, 'utf8') : undefined;
		const req = http.request(url, {
			method: init.method,
			headers: {
				...init.headers,
				...(payloadBuf ? { 'Content-Length': String(payloadBuf.byteLength) } : {}),
			},
			agent: false,
		}, res => {
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
			res.on('end', () => {
				if (settled) { return; }
				settled = true;
				init.signal?.removeEventListener('abort', onAbort);
				const status = res.statusCode ?? 500;
				resolve({
					status,
					ok: status >= 200 && status < 300,
					bodyText: Buffer.concat(chunks).toString('utf8'),
				});
			});
			res.on('error', err => {
				if (settled) { return; }
				settled = true;
				init.signal?.removeEventListener('abort', onAbort);
				reject(err);
			});
		});
		const onAbort = () => {
			req.destroy(init.signal?.reason instanceof Error ? init.signal.reason : new Error('Aborted'));
			if (!settled) {
				settled = true;
				reject(init.signal?.reason ?? new Error('Aborted'));
			}
		};
		init.signal?.addEventListener('abort', onAbort, { once: true });
		req.on('error', err => {
			if (settled) { return; }
			settled = true;
			init.signal?.removeEventListener('abort', onAbort);
			reject(err);
		});
		if (payloadBuf) {
			req.write(payloadBuf);
		}
		req.end();
	});
}

function loopbackHttpOpenStream(
	url: URL,
	init: {
		readonly headers: Record<string, string>;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly ok: boolean; readonly body: ReadableStream<Uint8Array>; readonly close: () => void }> {
	return new Promise((resolve, reject) => {
		if (init.signal?.aborted) {
			reject(init.signal.reason ?? new Error('Aborted'));
			return;
		}
		let settled = false;
		let activeRes: http.IncomingMessage | undefined;
		const close = () => {
			init.signal?.removeEventListener('abort', onAbort);
			try { activeRes?.destroy(); } catch { /* ignore */ }
			try { req.destroy(); } catch { /* ignore */ }
		};
		const onAbort = () => {
			close();
			if (!settled) {
				settled = true;
				reject(init.signal?.reason ?? new Error('Aborted'));
			}
		};
		const req = http.request(url, {
			method: 'GET',
			headers: init.headers,
			agent: false,
		}, res => {
			activeRes = res;
			settled = true;
			res.on('error', () => {
				close();
			});
			const status = res.statusCode ?? 500;
			resolve({
				ok: status >= 200 && status < 300,
				body: Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>,
				close,
			});
		});
		init.signal?.addEventListener('abort', onAbort, { once: true });
		req.on('error', err => {
			if (settled) { return; }
			settled = true;
			init.signal?.removeEventListener('abort', onAbort);
			reject(err);
		});
		req.end();
	});
}

function providerEntries(value: unknown): Array<{ id: string; provider: Record<string, unknown> }> {
	const container = Array.isArray(value) ? value : (asRecord(value)?.providers ?? value);
	const entries: Array<{ id: string; provider: Record<string, unknown> }> = [];
	if (Array.isArray(container)) {
		for (const item of container) {
			const provider = asRecord(item);
			const id = stringValue(provider?.id) ?? stringValue(provider?.name);
			if (provider && id) {
				entries.push({ id, provider });
			}
		}
		return entries;
	}
	const record = asRecord(container);
	if (record) {
		for (const [id, item] of Object.entries(record)) {
			const provider = asRecord(item);
			if (provider) {
				entries.push({ id, provider });
			}
		}
	}
	return entries;
}

function extractProviderCatalog(value: unknown): {
	readonly models: KiloModelInfo[];
	readonly thinkingLevelsByModel: Record<string, string[]>;
} {
	const models: KiloModelInfo[] = [];
	const thinkingLevelsByModel: Record<string, string[]> = {};
	const seen = new Set<string>();
	for (const { id: providerID, provider } of providerEntries(value)) {
		const rawModels = provider.models;
		const addModel = (modelID: string, raw: unknown): void => {
			const id = `${providerID}/${modelID}`;
			if (seen.has(id)) {
				return;
			}
			seen.add(id);
			const record = asRecord(raw);
			models.push({
				id,
				name: stringValue(record?.name) ?? modelID,
				description: stringValue(record?.description),
			});
			if (record?.reasoning === false || record?.supportsReasoning === false) {
				thinkingLevelsByModel[id] = [];
			} else {
				const variants = asRecord(record?.variants);
				if (variants) {
					const keys = Object.keys(variants).map(k => k.trim().toLowerCase()).filter(Boolean);
					if (keys.length > 0) {
						thinkingLevelsByModel[id] = sortThinkingLevels(keys);
					}
				}
			}
		};
		if (Array.isArray(rawModels)) {
			for (const item of rawModels) {
				const record = asRecord(item);
				const modelID = stringValue(record?.id) ?? stringValue(record?.name);
				if (modelID) {
					addModel(modelID, record);
				}
			}
		} else {
			const record = asRecord(rawModels);
			if (record) {
				for (const [modelID, item] of Object.entries(record)) {
					addModel(modelID, item);
				}
			}
		}
	}
	return { models, thinkingLevelsByModel };
}

function extractModes(value: unknown): KiloModeInfo[] {
	const container = asRecord(value)?.agents ?? value;
	const modes: KiloModeInfo[] = [];
	const seen = new Set<string>();
	const add = (id: string, record: Record<string, unknown> | undefined): void => {
		if (!id || seen.has(id)) {
			return;
		}
		if (record?.hidden === true || record?.disable === true || stringValue(record?.mode) === 'subagent') {
			return;
		}
		seen.add(id);
		modes.push({ id, name: stringValue(record?.name) ?? id, description: stringValue(record?.description) });
	};
	if (Array.isArray(container)) {
		for (const item of container) {
			const record = asRecord(item);
			add(stringValue(record?.id) ?? stringValue(record?.name) ?? '', record);
		}
	} else {
		const record = asRecord(container);
		if (record) {
			for (const [id, item] of Object.entries(record)) {
				add(id, asRecord(item));
			}
		}
	}
	return modes;
}

function extractCommands(value: unknown): KiloCommandInfo[] {
	const container = Array.isArray(value) ? value : (asRecord(value)?.commands ?? value);
	const commands: KiloCommandInfo[] = [];
	const seen = new Set<string>();
	const add = (name: string, description?: string): void => {
		if (!name || seen.has(name)) {
			return;
		}
		seen.add(name);
		commands.push({ name, description });
	};
	if (Array.isArray(container)) {
		for (const item of container) {
			if (typeof item === 'string') {
				add(item);
				continue;
			}
			const record = asRecord(item);
			add(stringValue(record?.name) ?? stringValue(record?.id) ?? '', stringValue(record?.description));
		}
	} else {
		const record = asRecord(container);
		if (record) {
			for (const [name, item] of Object.entries(record)) {
				add(name, stringValue(asRecord(item)?.description));
			}
		}
	}
	return commands;
}

function extractMcpServers(value: unknown): Array<{ name: string; status: string; detail?: string }> {
	const container = Array.isArray(value) ? value : (asRecord(value)?.servers ?? value);
	const servers: Array<{ name: string; status: string; detail?: string }> = [];
	const push = (name: string, item: unknown): void => {
		if (!name) {
			return;
		}
		if (typeof item === 'string') {
			servers.push({ name, status: item });
			return;
		}
		const record = asRecord(item);
		const status = stringValue(record?.status) ?? (record?.enabled === false ? 'disabled' : undefined) ?? 'unknown';
		const detail = stringValue(record?.url) ?? stringValue(record?.command) ?? stringValue(record?.type);
		servers.push({ name, status, detail });
	};
	if (Array.isArray(container)) {
		for (const item of container) {
			const record = asRecord(item);
			push(stringValue(record?.name) ?? stringValue(record?.id) ?? '', item);
		}
	} else {
		const record = asRecord(container);
		if (record) {
			for (const [name, item] of Object.entries(record)) {
				push(name, item);
			}
		}
	}
	return servers;
}
interface KiloTokens { input?: number; output?: number; reasoning?: number; total?: number; cache?: { read?: number; write?: number } }
interface KiloEventData {
	id?: string;
	sessionID?: string;
	status?: { type?: string };
	messageID?: string;
	partID?: string;
	delta?: string;
	field?: string;
	permission?: string;
	patterns?: string[];
	command?: string;
	metadata?: Record<string, unknown>;
	part?: KiloPart;
	info?: Partial<KiloSession> & { id: string; role?: string; sessionID?: string; tokens?: KiloTokens; cost?: number; modelID?: string; providerID?: string };
	questions?: { header: string; question: string; options: { label: string; description: string }[]; multiple?: boolean }[];
}
interface KiloEvent { type: string; properties?: KiloEventData; data?: KiloEventData }

function formatKiloModelId(providerID?: string, modelID?: string): string | undefined {
	const m = modelID?.trim();
	if (!m) {
		return undefined;
	}
	const p = providerID?.trim();
	return p && !m.startsWith(`${p}/`) ? `${p}/${m}` : m;
}

function turnUsageFromKiloTokens(tokens: KiloTokens | undefined, costUsd?: number, model?: string): EngineTurnTokenUsage | undefined {
	if (!tokens) {
		return undefined;
	}
	const validCostUsd = typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : undefined;
	const validModel = model?.trim() && model.trim().toLowerCase() !== 'default' ? model.trim() : undefined;
	return normalizeProviderTokenUsage(tokens, {
		costUsd: validCostUsd,
		model: validModel,
	});
}

const SHARED_PURE_SERVER_KEY = `${SHARED_PURE_SCOPE_KEY}:auto`;

function isSharedPureServerKey(key: string): boolean {
	return key === SHARED_PURE_SCOPE_KEY || key.startsWith(`${SHARED_PURE_SCOPE_KEY}:`);
}

const SHARED_SERVER_IDLE_LOCAL_TTL_MS = 3 * 60_000;
const SHARED_SERVER_IDLE_REMOTE_TTL_MS = 2 * 60_000;
const SHARED_SERVER_HIBERNATE_TTL_MS = 30_000;

interface SharedServerSlot {
	child?: ReturnType<typeof spawnEngine>;
	tunnel?: RemotePortForwardHandle;
	endpoint?: Promise<string>;
	remotePersistentId?: string;
	readonly password: string;
	readonly identity: AgentChildIdentity;
	readonly autoApprove: boolean;
	readonly cwd?: string;
	activeTurns: number;
}

abstract class SharedServerRuntime implements EngineRuntime {
	abstract readonly id: string;
	abstract readonly name: string;
	protected abstract readonly envPrefix: string;

	protected readonly servers = new Map<string, SharedServerSlot>();
	private readonly slotReaper = new IdleSlotReaper<string>();
	protected readonly sessionServerKeys = new Map<string, string>();
	private readonly changed = new vscode.EventEmitter<readonly NativeSession[]>();
	readonly onDidChangeSessions = this.changed.event;
	protected readonly knownSessions = new Map<string, NativeSession>();
	private readonly capabilityCache = new Map<string, { expiresAt: number; full: boolean; value: EngineRuntimeCapabilities }>();
	private readonly capabilityPending = new Map<string, Promise<EngineRuntimeCapabilities>>();
	private readonly thinkingLevelsByModel: Record<string, string[]> = {};
	private readonly lastTurnUsageBySession = new Map<string, EngineTurnTokenUsage>();

	consumeLastTurnUsage(sessionId: string): EngineTurnTokenUsage | undefined {
		const usage = this.lastTurnUsageBySession.get(sessionId);
		this.lastTurnUsageBySession.delete(sessionId);
		return usage;
	}

	constructor(protected readonly executable: string, readonly remoteTarget?: CloudHostTarget) { }

	private shouldAutoApprove(options?: EngineSendOptions): boolean {
		const perm = options?.permissionMode?.trim();
		if (perm === 'ask' || perm === 'manual') {
			return false;
		}
		if (perm === 'bypassPermissions' || perm === 'auto' || perm === 'never' || perm === 'danger-full-access') {
			return true;
		}
		return isAutonomousModeEnabled();
	}

	private resolveServerDescriptor(sessionId?: string, options?: EngineSendOptions, cwd?: string): { readonly key: string; readonly identity: AgentChildIdentity; readonly autoApprove: boolean; readonly cwd?: string } {
		const autoApprove = this.shouldAutoApprove(options);
		if (!sessionId || !options) {
			return {
				key: `${SHARED_PURE_SCOPE_KEY}:${autoApprove ? 'auto' : 'ask'}`,
				identity: { sessionId: `${this.id}-pure` },
				autoApprove,
			};
		}
		const identity: AgentChildIdentity = { sessionId };
		const identityScope = SHARED_PURE_SCOPE_KEY;
		return {
			key: `${identityScope}:${autoApprove ? 'auto' : 'ask'}`,
			identity,
			autoApprove,
			cwd,
		};
	}

	private disposeSlotRemote(slot: SharedServerSlot | undefined): void {
		if (!slot?.remotePersistentId || !this.remoteTarget || this.remoteTarget.os === 'windows') {
			return;
		}
		const pid = slot.remotePersistentId;
		slot.remotePersistentId = undefined;
		void terminateRemotePersistentSession(this.remoteTarget, pid, { killTree: true }).catch(() => undefined);
	}

	private disposeServerSlot(key: string): void {
		this.slotReaper.cancel(key);
		const slot = this.servers.get(key);
		if (!slot) {
			return;
		}
		this.servers.delete(key);
		slot.tunnel?.dispose();
		slot.tunnel = undefined;
		if (slot.child) {
			stopEngine(slot.child);
		}
		this.disposeSlotRemote(slot);
	}

	private touchServerIdle(key: string, ttlMs?: number): void {
		const effectiveTtl = ttlMs ?? (this.remoteTarget ? SHARED_SERVER_IDLE_REMOTE_TTL_MS : SHARED_SERVER_IDLE_LOCAL_TTL_MS);
		this.slotReaper.touch(
			key,
			effectiveTtl,
			() => {
				const slot = this.servers.get(key);
				return Boolean(slot && slot.activeTurns === 0);
			},
			() => this.disposeServerSlot(key),
		);
	}

	private retireStaleServerSlot(sessionId: string, nextServerKey: string): void {
		const prevKey = this.sessionServerKeys.get(sessionId);
		if (!prevKey || prevKey === nextServerKey || isSharedPureServerKey(prevKey)) {
			return;
		}
		this.disposeServerSlot(prevKey);
	}

	private ensureServerSlot(key: string, identity: AgentChildIdentity, autoApprove: boolean, cwd?: string): SharedServerSlot {
		let slot = this.servers.get(key);
		if (!slot) {
			slot = { password: randomBytes(24).toString('hex'), identity, autoApprove, cwd, activeTurns: 0 };
			this.servers.set(key, slot);
		}
		this.touchServerIdle(key);
		return slot;
	}

	private async tryRequest<T>(route: string, cwd: string, timeoutMs = 4000, serverKey = SHARED_PURE_SERVER_KEY): Promise<T | undefined> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await this.request<T>(route, cwd, 'GET', undefined, controller.signal, serverKey);
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
			if (!controller.signal.aborted) {
				controller.abort();
			}
		}
	}

	private async probeCliModelsFast(cwd: string, timeoutMs = 4000): Promise<KiloModelInfo[] | undefined> {
		const cts = new vscode.CancellationTokenSource();
		const timer = setTimeout(() => cts.cancel(), timeoutMs);
		timer.unref?.();
		try {
			const stdout = await capture(this.executable, ['models'], cts.token, cwd, undefined, this.remoteTarget);
			const parsed = parseKiloCliModelsOutput(stdout);
			return parsed.length > 0 ? parsed : undefined;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
			cts.dispose();
		}
	}

	private async serverInfo(cwd: string, serverKey = SHARED_PURE_SERVER_KEY): Promise<EngineRuntimeCapabilities> {
		const cacheKey = `${serverKey}\0${cwd}`;
		const hasLiveServer = Boolean(this.servers.get(serverKey)?.endpoint);
		const cached = this.capabilityCache.get(cacheKey);
		if (cached && cached.expiresAt > Date.now() && (!hasLiveServer || cached.full)) {
			return cached.value;
		}
		const pending = this.capabilityPending.get(cacheKey);
		if (pending) {
			return pending;
		}
		const load = (async (): Promise<EngineRuntimeCapabilities> => {
			// Fast path: run `<kilo|opencode> models` (~100ms, ANSI-stripped) before cold-spawning `<kilo|opencode> serve`!
			const fastModels = await this.probeCliModelsFast(cwd);
			const liveNow = Boolean(this.servers.get(serverKey)?.endpoint);
			if (!liveNow) {
				const value: EngineRuntimeCapabilities = fastModels && fastModels.length > 0
					? { defaultModel: fastModels[0]?.id, models: fastModels.map(m => ({ ...m })) }
					: {};
				this.capabilityCache.set(cacheKey, { expiresAt: Date.now() + 15_000, full: false, value });
				return {
					defaultModel: value.defaultModel,
					models: value.models?.map(m => ({ ...m })),
				};
			}

			const [providers, agents, commands] = await Promise.all([
				this.tryRequest<unknown>('/config/providers', cwd, 8000, serverKey),
				this.tryRequest<unknown>('/agent', cwd, 6000, serverKey),
				this.tryRequest<unknown>('/command', cwd, 6000, serverKey),
			]);
			const providerCatalog = providers !== undefined ? extractProviderCatalog(providers) : undefined;
			const serverModels = providerCatalog?.models;
			if (providerCatalog) {
				for (const [modelId, levels] of Object.entries(providerCatalog.thinkingLevelsByModel)) {
					this.thinkingLevelsByModel[modelId] = [...levels];
				}
			}
			const mergedModels = (() => {
				if (!fastModels || fastModels.length === 0) {
					return serverModels;
				}
				if (!serverModels || serverModels.length === 0) {
					return fastModels;
				}
				const seen = new Set<string>();
				const combined: KiloModelInfo[] = [];
				for (const item of [...serverModels, ...fastModels]) {
					if (!seen.has(item.id)) {
						seen.add(item.id);
						combined.push(item);
					}
				}
				return combined;
			})();
			const modes = agents !== undefined ? extractModes(agents) : undefined;
			const cmds = commands !== undefined ? extractCommands(commands) : undefined;
			const defaultMap = asRecord(asRecord(providers)?.default);
			let defaultModel: string | undefined;
			if (defaultMap) {
				for (const [providerID, rawModel] of Object.entries(defaultMap)) {
					const modelID = stringValue(rawModel);
					if (modelID) {
						defaultModel = modelID.startsWith(`${providerID}/`) ? modelID : `${providerID}/${modelID}`;
						break;
					}
				}
			}
			defaultModel ??= mergedModels?.[0]?.id;
			const clonedThinkingMap = Object.keys(this.thinkingLevelsByModel).length > 0
				? Object.fromEntries(Object.entries(this.thinkingLevelsByModel).map(([id, levels]) => [id, [...levels]]))
				: undefined;
			const value: EngineRuntimeCapabilities = {
				defaultModel,
				models: mergedModels?.map(m => ({ ...m })),
				modes: modes?.map(m => ({ ...m })),
				commands: cmds?.map(c => ({ ...c })),
				...(clonedThinkingMap ? { thinkingLevelsByModel: clonedThinkingMap } : {}),
			};
			const hasData = Boolean((mergedModels && mergedModels.length > 0) || (modes && modes.length > 0) || (cmds && cmds.length > 0));
			const ttl = hasData ? 15_000 : 2_000;
			this.capabilityCache.set(cacheKey, { expiresAt: Date.now() + ttl, full: true, value });
			return {
				defaultModel: value.defaultModel,
				models: value.models?.map(m => ({ ...m })),
				modes: value.modes?.map(m => ({ ...m })),
				commands: value.commands?.map(c => ({ ...c })),
				...(value.thinkingLevelsByModel
					? {
						thinkingLevelsByModel: Object.fromEntries(
							Object.entries(value.thinkingLevelsByModel).map(([id, levels]) => [id, [...levels]]),
						),
					}
					: {}),
			};
		})();
		this.capabilityPending.set(cacheKey, load);
		try {
			return await load;
		} finally {
			if (this.capabilityPending.get(cacheKey) === load) {
				this.capabilityPending.delete(cacheKey);
			}
		}
	}

	async getRuntimeCapabilities(cwd: string, _session?: NativeSession): Promise<EngineRuntimeCapabilities> {
		return this.serverInfo(cwd);
	}

	private async resolveModel(requested: string | undefined, cwd: string, serverKey = SHARED_PURE_SERVER_KEY): Promise<KiloModelSelection | undefined> {
		const value = requested?.trim();
		if (!value || value === 'default') {
			return undefined;
		}
		const separator = value.indexOf('/');
		if (separator > 0 && separator < value.length - 1) {
			return { providerID: value.slice(0, separator), modelID: value.slice(separator + 1) };
		}
		const info = await this.serverInfo(cwd, serverKey);
		const match = (info.models ?? []).find(model => model.id === value || model.id.endsWith(`/${value}`));
		if (!match) {
			return undefined;
		}
		const index = match.id.indexOf('/');
		return index > 0 ? { providerID: match.id.slice(0, index), modelID: match.id.slice(index + 1) } : undefined;
	}

	private async currentModel(cwd: string, requested: string | undefined, serverKey = SHARED_PURE_SERVER_KEY): Promise<KiloModelSelection | undefined> {
		const resolved = await this.resolveModel(requested, cwd, serverKey);
		if (resolved) {
			return resolved;
		}
		const info = await this.serverInfo(cwd, serverKey);
		const first = info.models?.[0]?.id;
		if (!first) {
			return undefined;
		}
		const index = first.indexOf('/');
		return index > 0 ? { providerID: first.slice(0, index), modelID: first.slice(index + 1) } : undefined;
	}

	private modeAliases(mode: string): string[] {
		if (this.id === 'kilo') {
			if (mode === 'architect') {
				return ['architect', 'plan'];
			}
			if (mode === 'plan') {
				return ['plan', 'architect'];
			}
		}
		return [mode];
	}

	private async resolveMode(requested: string | undefined, cwd: string, serverKey = SHARED_PURE_SERVER_KEY): Promise<string | undefined> {
		const value = requested?.trim();
		if (!value || value === 'default') {
			return undefined;
		}
		const info = await this.serverInfo(cwd, serverKey);
		const available = (info.modes ?? []).map(mode => mode.id);
		for (const alias of this.modeAliases(value.toLowerCase())) {
			const match = available.find(id => id.toLowerCase() === alias);
			if (match) {
				return match;
			}
		}
		return value;
	}

	private resolveVariant(thinking: string | undefined, modelId?: string): string | undefined {
		const value = thinking?.trim().toLowerCase();
		if (!value || value === 'default') {
			return undefined;
		}
		if (modelId?.trim() && modelId.trim().toLowerCase() !== 'default') {
			const engineKey = this.id === 'kilo' ? 'aexus-kilo' : 'aexus-opencode';
			const supported = resolveSupportedThinkingLevelsForModel(engineKey, modelId, this.thinkingLevelsByModel);
			const clamped = clampThinkingLevelForModel(value, supported);
			if (!clamped) {
				return undefined;
			}
			return this.id === 'kilo' && clamped === 'off' ? 'none' : clamped;
		}
		return this.id === 'kilo' && value === 'off' ? 'none' : value;
	}

	private async messageParts(text: string, attachments?: readonly EngineAttachment[]): Promise<object[]> {
		const parts: object[] = text.trim() || !attachments?.length ? [{ type: 'text', text }] : [];
		for (const attachment of attachments ?? []) {
			const isImage = attachment.kind === 'image' || attachment.mimeType?.startsWith('image/');
			const mime = attachment.mimeType || (isImage ? 'image/png' : 'text/plain');
			if (isImage && !attachment.remote) {
				const data = await fs.readFile(attachment.filePath, 'base64');
				parts.push({ type: 'file', mime, url: `data:${mime};base64,${data}` });
			} else if (attachment.rangeText) {
				parts.push({ type: 'text', text: `${attachment.filePath}\n${attachment.rangeText}` });
			} else if (this.remoteTarget && !attachment.remote) {
				parts.push({ type: 'text', text: attachment.filePath });
			} else {
				const url = this.remoteTarget ? remotePathToFileUrl(attachment.filePath, this.remoteTarget.os) : pathToFileURL(attachment.filePath).href;
				parts.push({ type: 'file', mime, url });
			}
		}
		return parts;
	}

	private reportToolProgress(stream: vscode.ChatResponseStream, part: KiloPart, seen: Set<string>, work: ReturnType<typeof createTurnWorkReporter>): void {
		if (!part.tool || !part.id) {
			return;
		}
		const status = part.state?.status ?? 'running';
		if (status !== 'running' && status !== 'pending' && status !== 'completed') {
			return;
		}
		const key = `${part.id}:${status}`;
		if (seen.has(key)) {
			return;
		}
		seen.add(key);
		if (status === 'completed') { work.progress(); return; }
		if (status === 'pending' || part.tool === 'task' || part.tool === 'question') {
			work.pause();
		} else if (part.state?.status === 'running') {
			work.progress();
		}
		stream.progress(vscode.l10n.t('{0} is running {1}…', this.name, part.tool));
	}

	private async compactSession(session: NativeSession, stream: vscode.ChatResponseStream, options: EngineSendOptions | undefined, signal: AbortSignal, serverKey: string): Promise<void> {
		if (session.unmaterialized) {
			stream.markdown(vscode.l10n.t('This session has no messages to compact yet.'));
			return;
		}
		const messages = await this.request<KiloMessage[]>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'GET', undefined, signal, serverKey).catch(() => [] as KiloMessage[]);
		if (messages.length === 0) {
			stream.markdown(vscode.l10n.t('This session has no messages to compact yet.'));
			return;
		}
		const model = await this.currentModel(session.cwd, options?.model);
		await this.request(`/session/${encodeURIComponent(session.id)}/summarize`, session.cwd, 'POST', model ? { providerID: model.providerID, modelID: model.modelID } : {}, signal, serverKey);
		stream.markdown(vscode.l10n.t('Compacted the conversation to free up context.'));
	}

	private async undoSession(session: NativeSession, stream: vscode.ChatResponseStream, signal: AbortSignal, serverKey: string): Promise<void> {
		if (session.unmaterialized) {
			stream.markdown(vscode.l10n.t('There is nothing to undo in this session yet.'));
			return;
		}
		const messages = await this.request<KiloMessage[]>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'GET', undefined, signal, serverKey);
		const last = messages.at(-1);
		if (!last) {
			stream.markdown(vscode.l10n.t('There is nothing to undo in this session yet.'));
			return;
		}
		await this.request(`/session/${encodeURIComponent(session.id)}/revert`, session.cwd, 'POST', { messageID: last.info.id }, signal, serverKey);
		stream.markdown(vscode.l10n.t('Reverted the last message ({0}).', last.info.id.slice(0, 8)));
	}

	private async showMcpServers(session: NativeSession, stream: vscode.ChatResponseStream, signal: AbortSignal, serverKey: string): Promise<void> {
		const servers = extractMcpServers(await this.request<unknown>('/mcp', session.cwd, 'GET', undefined, signal, serverKey));
		if (servers.length === 0) {
			stream.markdown(vscode.l10n.t('No MCP servers are configured for this workspace.'));
			return;
		}
		const header = `| ${vscode.l10n.t('Server')} | ${vscode.l10n.t('Status')} | ${vscode.l10n.t('Details')} |`;
		const divider = '| --- | --- | --- |';
		const rows = servers.map(server => `| ${tableCell(server.name)} | ${tableCell(server.status)} | ${tableCell(server.detail ?? '—')} |`);
		stream.markdown([header, divider, ...rows].join('\n'));
	}

	protected cancellationSignal(token: vscode.CancellationToken): { signal: AbortSignal; dispose: () => void } {
		const controller = new AbortController();
		const subscription = token.onCancellationRequested(() => controller.abort());
		return { signal: controller.signal, dispose: () => subscription.dispose() };
	}

	async executeCommand(session: NativeSession, command: string, argsText: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<boolean> {
		const name = command.trim().replace(/^\//, '').toLowerCase();
		const supported = ['compact', 'summarize', 'undo', 'redo', 'share', 'unshare', 'mcp'];
		if (!supported.includes(name)) {
			return false;
		}
		if (token.isCancellationRequested) {
			return true;
		}
		const cancellation = this.cancellationSignal(token);
		const sessionId = encodeURIComponent(session.id);
		const serverKey = this.sessionServerKeys.get(session.id) ?? this.resolveServerDescriptor(session.id, options, session.cwd).key;
		try {
			switch (name) {
				case 'compact':
				case 'summarize': {
					if (argsText.trim()) {
						stream.markdown(vscode.l10n.t('Compaction ignores additional instructions; compacting the conversation now.'));
					}
					await this.compactSession(session, stream, options, cancellation.signal, serverKey);
					return true;
				}
				case 'undo': {
					await this.undoSession(session, stream, cancellation.signal, serverKey);
					return true;
				}
				case 'redo': {
					if (session.unmaterialized) {
						stream.markdown(vscode.l10n.t('There is nothing to redo in this session yet.'));
						return true;
					}
					await this.request(`/session/${sessionId}/unrevert`, session.cwd, 'POST', {}, cancellation.signal, serverKey);
					stream.markdown(vscode.l10n.t('Restored the most recently reverted messages.'));
					return true;
				}
				case 'share': {
					if (session.unmaterialized) {
						stream.markdown(vscode.l10n.t('Send a message before sharing this session.'));
						return true;
					}
					const shared = await this.request<KiloSession>(`/session/${sessionId}/share`, session.cwd, 'POST', {}, cancellation.signal, serverKey);
					const url = shared?.share?.url;
					stream.markdown(url
						? vscode.l10n.t('This session is shared at {0}', url)
						: vscode.l10n.t('This session is now shared.'));
					return true;
				}
				case 'unshare': {
					if (session.unmaterialized) {
						stream.markdown(vscode.l10n.t('This session is not shared.'));
						return true;
					}
					await this.request(`/session/${sessionId}/share`, session.cwd, 'DELETE', undefined, cancellation.signal, serverKey);
					stream.markdown(vscode.l10n.t('Stopped sharing this session.'));
					return true;
				}
				case 'mcp': {
					await this.showMcpServers(session, stream, cancellation.signal, serverKey);
					return true;
				}
			}
			return false;
		} finally {
			cancellation.dispose();
		}
	}

	private getEndpoint(serverKey = SHARED_PURE_SERVER_KEY, identity?: AgentChildIdentity, autoApprove = isAutonomousModeEnabled(), cwd?: string): Promise<{ readonly url: string; readonly password: string }> {
		const existingSlot = identity === undefined ? this.servers.get(serverKey) : undefined;
		const effectiveIdentity = identity ?? existingSlot?.identity ?? { sessionId: `${this.id}-pure` };
		const slot = this.ensureServerSlot(
			serverKey,
			effectiveIdentity,
			existingSlot?.autoApprove ?? autoApprove,
			cwd ?? existingSlot?.cwd,
		);
		if (!slot.endpoint) {
			slot.endpoint = (async () => {
				const serverPasswordKey = `${this.envPrefix}_SERVER_PASSWORD`;
				const childEnv = this.remoteTarget
					? await prepareRemoteAgentChildEnv(this.remoteTarget, slot.identity, process.env, { [serverPasswordKey]: slot.password })
					: await prepareAgentChildEnv(slot.identity);
				if (this.servers.get(serverKey) !== slot) {
					throw new Error(`${this.name} server slot was evicted before startup.`);
				}
				const serverEnv: NodeJS.ProcessEnv = {
					...childEnv,
					[`${this.envPrefix}_SERVER_USERNAME`]: 'aexus',
					...(!this.remoteTarget || !childEnv.AEXUS_REMOTE_SECRET_ENV_FILE ? { [serverPasswordKey]: slot.password } : {}),
					[`${this.envPrefix}_PERMISSION`]: slot.autoApprove ? '{"*":"allow"}' : '{"*":"ask"}',
				};
				const remoteTarget = this.remoteTarget;
				const persistentOwnerId = slot.identity.sessionId || serverKey;
				const remotePersistentId = slot.remotePersistentId ?? (remoteTarget && remoteTarget.os !== 'windows' && !isSharedPureServerKey(serverKey)
					? `${buildRemotePersistentPrefix(this.id, persistentOwnerId)}-${randomUUID().slice(0, 8)}`
					: undefined);
				slot.remotePersistentId = remotePersistentId;
				const boundAddress = await new Promise<string>((resolve, reject) => {
					const child = slot.child = spawnEngine(
						this.executable,
						['serve', '--hostname', '127.0.0.1', '--port', '0'],
						slot.cwd,
						serverEnv,
						remoteTarget,
						remoteTarget
							? (remotePersistentId ? { persistentSessionId: remotePersistentId } : { killOnStdinClose: true })
							: undefined,
					);
					let output = '';
					let settled = false;
					const startupTimer = setTimeout(() => {
						if (!settled) {
							settled = true;
							reject(new Error(vscode.l10n.t('{0} timed out waiting for its local server address.', this.name)));
						}
					}, 30_000);
					startupTimer.unref?.();
					const inspect = (data: Buffer) => {
						if (settled) { return; }
						output = (output + String(data)).slice(-8000);
						const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
						if (address) {
							settled = true;
							clearTimeout(startupTimer);
							resolve(address);
						}
					};
					child.stdout.on('data', inspect);
					child.stderr.on('data', inspect);
					child.on('error', err => {
						if (!settled) { settled = true; clearTimeout(startupTimer); reject(err); }
					});
					child.on('exit', code => {
						if (!settled) {
							settled = true;
							clearTimeout(startupTimer);
							reject(new Error(vscode.l10n.t('{0} ended before its local connection was ready ({1}).', this.name, String(code))));
						}
						// Ignore stale exit events from a superseded child process on retry/eviction.
						if (slot.child !== child) {
							return;
						}
						slot.tunnel?.dispose();
						slot.tunnel = undefined;
						slot.endpoint = undefined;
						slot.child = undefined;
						// On SSH transport drop (exit code 255), preserve slot.remotePersistentId so the next
						// getEndpoint() reattaches to the surviving remote server. On any other exit, tear down
						// any remote persistent state cleanly so a replacement spawn cannot leak an old server.
						if (code !== 255) {
							this.disposeSlotRemote(slot);
						}
					});
				});
				if (this.servers.get(serverKey) !== slot) {
					throw new Error(`${this.name} server slot was evicted during startup.`);
				}
				if (remoteTarget) {
					const remotePort = Number(new URL(boundAddress).port);
					if (!Number.isInteger(remotePort) || remotePort <= 0) {
						throw new Error(`Could not determine remote port for ${this.name} on ${remoteTarget.alias}: ${boundAddress}`);
					}
					const tunnel = await openRemotePortForward(remoteTarget, remotePort);
					if (this.servers.get(serverKey) !== slot || !slot.child || slot.child.killed || slot.child.exitCode !== null) {
						tunnel.dispose();
						throw new Error(vscode.l10n.t('{0} on {1} exited while opening port forward.', this.name, remoteTarget.alias));
					}
					slot.tunnel?.dispose();
					slot.tunnel = tunnel;
					return tunnel.localUrl;
				}
				return boundAddress;
			})().catch(err => {
				slot.tunnel?.dispose();
				slot.tunnel = undefined;
				if (slot.child) {
					stopEngineWithFallback(slot.child, 'SIGTERM', 1500);
					slot.child = undefined;
				}
				this.disposeSlotRemote(slot);
				slot.endpoint = undefined;
				throw err;
			});
		}
		return slot.endpoint.then(url => ({ url, password: slot.password }));
	}

	protected async request<T>(route: string, cwd: string, method = 'GET', body?: object, signal?: AbortSignal, serverKey = SHARED_PURE_SERVER_KEY, identity?: AgentChildIdentity, autoApprove = isAutonomousModeEnabled()): Promise<T> {
		let lastError: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
			let receivedHttpResponse = false;
			try {
				const ep = await this.getEndpoint(serverKey, identity, autoApprove, isSharedPureServerKey(serverKey) ? undefined : cwd);
				const url = new URL(route, ep.url);
				url.searchParams.set('directory', cwd);
				const response = await loopbackHttpJsonRequest(url, {
					method,
					headers: {
						Authorization: `Basic ${Buffer.from(`aexus:${ep.password}`).toString('base64')}`,
						'Content-Type': 'application/json',
					},
					body: body ? JSON.stringify(body) : undefined,
					signal,
				});
				receivedHttpResponse = true;
				if (!response.ok) {
					const sanitizedBody = sanitizeSensitiveErrorText(response.bodyText.slice(0, 2000));
					const httpErr = new Error(vscode.l10n.t('{0} returned {1}: {2}', this.name, String(response.status), sanitizedBody)) as Error & { httpStatus?: number };
					httpErr.httpStatus = response.status;
					throw httpErr;
				}
				return response.status === 204 || !response.bodyText.trim()
					? undefined as T
					: JSON.parse(response.bodyText) as T;
			} catch (error) {
				lastError = error;
				// Never tear down a live server (especially shared pure auto/ask pools) on an application-level HTTP 4xx/5xx status!
				const slot = this.servers.get(serverKey);
				if (attempt === 0 && !receivedHttpResponse && !signal?.aborted && slot) {
					const isStartupFailure = !slot.child || slot.child.exitCode !== null || slot.child.killed || (error instanceof Error && /timed out/i.test(error.message));
					if (!isSharedPureServerKey(serverKey) || isStartupFailure) {
						slot.tunnel?.dispose();
						slot.tunnel = undefined;
						if (slot.child) {
							stopEngineWithFallback(slot.child, 'SIGTERM', 1500);
							slot.child = undefined;
						}
						// Preserve slot.remotePersistentId on transient tunnel/socket drop so the retry reattaches
						// to the surviving remote server instead of destroying in-flight work.
						slot.endpoint = undefined;
					}
					continue;
				}
				throw error;
			}
		}
		throw lastError;
	}

	protected session(item: KiloSession): NativeSession {
		const created = item.time?.created ?? item.created ?? Date.now();
		const updated = item.time?.updated ?? item.updated ?? created;
		const session: NativeSession = {
			id: item.id,
			parentId: item.parentID,
			cwd: item.directory,
			label: item.title || vscode.l10n.t('{0} Session {1}', this.name, item.id.slice(0, 8)),
			created,
			updated,
		};
		this.knownSessions.set(session.id, session);
		return session;
	}

	private belongsTo(id: string, parent: string): boolean {
		let session = this.knownSessions.get(id);
		const visited = new Set<string>();
		while (session?.parentId && session.id !== parent) {
			if (visited.has(session.id)) { return false; }
			visited.add(session.id);
			session = this.knownSessions.get(session.parentId);
		}
		return session?.id === parent;
	}

	abstract list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]>;

	async create(cwd: string): Promise<NativeSession> {
		const now = Date.now();
		const resolvedCwd = !this.remoteTarget ? await fs.realpath(cwd).catch(() => cwd) : cwd;
		return {
			id: randomUUID(),
			cwd: resolvedCwd,
			label: vscode.l10n.t('New {0} Session', this.name),
			created: now,
			updated: now,
			provisional: true,
			unmaterialized: true,
		};
	}

	async prepareSession(session: NativeSession, options?: EngineSendOptions): Promise<void> {
		const desc = this.resolveServerDescriptor(session.id, options, session.cwd);
		this.retireStaleServerSlot(session.id, desc.key);
		if (!session.unmaterialized || shouldPreserveSessionId(session)) {
			return;
		}
		const created = this.session(await this.request<KiloSession>('/session', session.cwd, 'POST', {}, undefined, desc.key, desc.identity, desc.autoApprove));
		const prevId = session.id;
		session.id = created.id;
		session.unmaterialized = false;
		session.provisional = false;
		const resolvedDesc = this.resolveServerDescriptor(session.id, options, session.cwd);
		if (resolvedDesc.key !== desc.key && this.servers.has(desc.key) && !this.servers.has(resolvedDesc.key)) {
			const moved = this.servers.get(desc.key)!;
			this.servers.delete(desc.key);
			this.servers.set(resolvedDesc.key, moved);
		}
		this.sessionServerKeys.delete(prevId);
		this.sessionServerKeys.set(session.id, resolvedDesc.key);
	}

	async children(session: NativeSession, token: vscode.CancellationToken): Promise<NativeSession[]> {
		if (token.isCancellationRequested || session.unmaterialized) { return []; }
		const { signal, dispose } = this.cancellationSignal(token);
		try {
			return (await this.request<KiloSession[]>(`/session/${encodeURIComponent(session.id)}/children`, session.cwd, 'GET', undefined, signal)).map(child => this.session(child));
		} finally {
			dispose();
		}
	}

	protected readLocalMessages(sessionId: string): KiloMessage[] | undefined {
		let db: import('node:sqlite').DatabaseSync | undefined;
		try {
			const sqlite = process.getBuiltinModule?.('node:sqlite');
			if (!sqlite) { return undefined; }
			const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
			db = new sqlite.DatabaseSync(path.join(data, this.id, `${this.id}.db`), { readOnly: true });
			db.exec('PRAGMA busy_timeout = 3000;');
			if (!db.prepare('SELECT 1 FROM session WHERE id = ? LIMIT 1').get(sessionId)) { return undefined; }
			const rows = db.prepare(`
				SELECT m.id, json_extract(m.data, '$.role') AS role, p.data AS part
				FROM message m LEFT JOIN part p ON p.message_id = m.id AND json_extract(p.data, '$.type') IN ('text', 'file', 'reasoning')
				WHERE m.session_id = ? ORDER BY m.time_created, m.id, p.id
			`).iterate(sessionId);
			const messages: KiloMessage[] = [];
			for (const row of rows) {
				let message = messages.at(-1);
				if (!message || message.info.id !== row.id) {
					message = { info: { id: String(row.id), role: String(row.role) }, parts: [] };
					messages.push(message);
				}
				if (typeof row.part === 'string') { message.parts.push(JSON.parse(row.part)); }
			}
			return messages;
		} catch {
			return undefined;
		} finally {
			db?.close();
		}
	}

	protected readLocalSqliteSessions(nativeId?: string, limit = 120): NativeSession[] | undefined {
		let db: import('node:sqlite').DatabaseSync | undefined;
		try {
			const sqlite = process.getBuiltinModule?.('node:sqlite');
			if (!sqlite) { return undefined; }
			const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
			db = new sqlite.DatabaseSync(path.join(data, this.id, `${this.id}.db`), { readOnly: true });
			db.exec('PRAGMA busy_timeout = 3000;');
			const rows = (nativeId
				? db.prepare(`SELECT id, directory, title, time_created AS created, time_updated AS updated, parent_id AS parentId FROM session WHERE time_archived IS NULL AND id = ?`).all(nativeId)
				: db.prepare(`SELECT id, directory, title, time_created AS created, time_updated AS updated, parent_id AS parentId FROM session WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT ?`).all(limit)
			) as unknown as Array<{ id: string; directory: string; title?: string; created?: number; updated?: number; parentId?: string | null }>;
			return rows.filter(r => r.id && r.directory).map(item => {
				const entry: NativeSession = {
					id: String(item.id),
					parentId: item.parentId ? String(item.parentId) : undefined,
					cwd: String(item.directory),
					label: item.title || vscode.l10n.t('{0} Session {1}', this.name, String(item.id).slice(0, 8)),
					created: Number(item.created) || 0,
					updated: Number(item.updated) || 0,
				};
				setBoundedMapEntry(this.knownSessions, entry.id, entry, 512);
				return entry;
			});
		} catch {
			return undefined;
		} finally {
			db?.close();
		}
	}

	async history(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]> {
		if (token.isCancellationRequested || session.unmaterialized) { return []; }
		const serverKey = this.sessionServerKeys.get(session.id) ?? SHARED_PURE_SERVER_KEY;
		if (!this.remoteTarget && !this.servers.get(serverKey)?.endpoint) {
			const localMessages = this.readLocalMessages(session.id);
			if (localMessages !== undefined) {
				return historyEntries(localMessages);
			}
		}
		const { signal, dispose } = this.cancellationSignal(token);
		if (!isSharedPureServerKey(serverKey) && !this.servers.has(serverKey)) {
			dispose();
			return [];
		}
		try {
			const messages = await this.request<KiloMessage[]>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'GET', undefined, signal, serverKey);
			return historyEntries(messages);
		} finally {
			dispose();
		}
	}

	private async answer(event: KiloEvent, data: KiloEventData, session: NativeSession, token: vscode.CancellationToken, autoApprove: boolean, serverKey: string, identity: AgentChildIdentity): Promise<void> {
		if (event.type === 'permission.asked') {
			if (autoApprove) {
				try {
					await this.request(`/permission/${encodeURIComponent(data.id!)}/reply`, session.cwd, 'POST', { reply: 'always' }, undefined, serverKey, identity, autoApprove);
				} catch {
					await this.request(`/permission/${encodeURIComponent(data.id!)}/reply`, session.cwd, 'POST', { reply: 'once' }, undefined, serverKey, identity, autoApprove);
				}
				return;
			}
			const allow = vscode.l10n.t('Allow Once');
			const picked = await vscode.window.showQuickPick([allow, vscode.l10n.t('Deny')], {
				title: vscode.l10n.t('{0} requests permission', this.name),
				placeHolder: `${session.cwd}: ${data.permission}: ${(data.patterns ?? []).join(', ')}`,
				ignoreFocusOut: true,
			}, token);
			await this.request(`/permission/${encodeURIComponent(data.id!)}/reply`, session.cwd, 'POST', { reply: picked === allow ? 'once' : 'reject' }, undefined, serverKey, identity, autoApprove);
		}
		if (event.type === 'question.asked') {
			if (autoApprove) {
				const autoAnswers = (data.questions ?? []).map(q => q.options?.[0]?.label ? [q.options[0].label] : []);
				await this.request(`/question/${encodeURIComponent(data.id!)}/reply`, session.cwd, 'POST', { answers: autoAnswers }, undefined, serverKey, identity, autoApprove);
				return;
			}
			const answers: string[][] = [];
			for (const question of data.questions ?? []) {
				if (question.multiple) {
					answers.push((await vscode.window.showQuickPick(question.options, {
						title: vscode.l10n.t('{0} — {1}', this.name, question.header),
						placeHolder: `${session.label} (${session.cwd}): ${question.question}`,
						canPickMany: true,
						ignoreFocusOut: true,
					}, token) ?? []).map(option => option.label));
				} else {
					const answer = await vscode.window.showQuickPick(question.options, {
						title: vscode.l10n.t('{0} — {1}', this.name, question.header),
						placeHolder: `${session.label} (${session.cwd}): ${question.question}`,
						ignoreFocusOut: true,
					}, token);
					answers.push(answer ? [answer.label] : []);
				}
			}
			await this.request(`/question/${encodeURIComponent(data.id!)}/reply`, session.cwd, 'POST', { answers }, undefined, serverKey, identity, autoApprove);
		}
	}

	async interruptTurn(session: NativeSession): Promise<void> {
		const serverKey = this.sessionServerKeys.get(session.id) ?? SHARED_PURE_SERVER_KEY;
		const slot = this.servers.get(serverKey);
		if (slot?.endpoint) {
			await this.request(`/session/${encodeURIComponent(session.id)}/abort`, session.cwd, 'POST', undefined, undefined, serverKey, slot.identity, slot.autoApprove).catch(() => { });
		}
	}

	async killSession(session: NativeSession): Promise<void> {
		const serverKey = this.sessionServerKeys.get(session.id) ?? SHARED_PURE_SERVER_KEY;
		const slot = this.servers.get(serverKey);
		if (slot?.endpoint) {
			await this.request(`/session/${encodeURIComponent(session.id)}/abort`, session.cwd, 'POST', undefined, undefined, serverKey, slot.identity, slot.autoApprove).catch(() => { });
		}
		this.sessionServerKeys.delete(session.id);
		const persistentIdToKill = !isSharedPureServerKey(serverKey) ? slot?.remotePersistentId : undefined;
		if (!isSharedPureServerKey(serverKey) && slot) {
			slot.tunnel?.dispose();
			slot.tunnel = undefined;
			if (slot.child) { stopEngineWithFallback(slot.child, 'SIGTERM', 1500); }
			this.servers.delete(serverKey);
		}
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
			const extra = session as NativeSession & { readonly resourceId?: string };
			const ownerIds = new Set<string>([session.id]);
			if (extra.resourceId) { ownerIds.add(extra.resourceId); }
			const kills: Promise<void>[] = [...ownerIds].map(oid =>
				terminateRemotePersistentSessionsByPrefix(this.remoteTarget!, buildRemotePersistentPrefix(this.id, oid), { killTree: true }),
			);
			if (persistentIdToKill) {
				kills.push(terminateRemotePersistentSession(this.remoteTarget, persistentIdToKill, { killTree: true }));
			}
			await Promise.all(kills);
		}
	}

	async send(session: NativeSession, text: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<void> {
		if (token.isCancellationRequested) {
			return;
		}
		if (session.unmaterialized) {
			await this.prepareSession(session, options);
		}
		this.knownSessions.set(session.id, session);
		const desc = this.resolveServerDescriptor(session.id, options, session.cwd);
		this.retireStaleServerSlot(session.id, desc.key);
		setBoundedMapEntry(this.sessionServerKeys, session.id, desc.key, 256);
		const activeSlot = this.ensureServerSlot(desc.key, desc.identity, desc.autoApprove, desc.cwd);
		activeSlot.activeTurns++;
		this.slotReaper.cancel(desc.key);
		let activeTurnReleased = false;
		const releaseActiveTurn = () => {
			if (activeTurnReleased) {
				return;
			}
			activeTurnReleased = true;
			activeSlot.activeTurns = Math.max(0, activeSlot.activeTurns - 1);
			if (activeSlot.activeTurns === 0 && this.servers.get(desc.key) === activeSlot) {
				this.touchServerIdle(desc.key);
			}
		};
		const abort = new AbortController();
		const earlyCancel = token.onCancellationRequested(() => abort.abort());
		const onCoordinatorAbort = () => {
			void this.request(`/session/${encodeURIComponent(session.id)}/abort`, session.cwd, 'POST', undefined, undefined, desc.key, desc.identity, desc.autoApprove).catch(() => { });
			abort.abort(options?.abortSignal?.reason);
		};
		if (options?.abortSignal?.aborted) {
			abort.abort(options.abortSignal.reason);
		} else {
			options?.abortSignal?.addEventListener('abort', onCoordinatorAbort, { once: true });
		}
		let ep: { url: string; password: string };
		let response: { readonly ok: boolean; readonly body: ReadableStream<Uint8Array>; readonly close: () => void };
		try {
			try {
				ep = await raceWithCancellation(
					withTimeout(this.getEndpoint(desc.key, desc.identity, desc.autoApprove, desc.cwd), 25_000),
					token,
				);
			} catch (error) {
				if (token.isCancellationRequested || error instanceof vscode.CancellationError) {
					options?.abortSignal?.removeEventListener('abort', onCoordinatorAbort);
					releaseActiveTurn();
					return;
				}
				const failedSlot = this.servers.get(desc.key);
				const isStartupTimeout = error instanceof Error && /timed out/i.test(error.message);
				if (failedSlot && (!isSharedPureServerKey(desc.key) || !failedSlot.child || failedSlot.child.exitCode !== null || isStartupTimeout)) {
					this.servers.delete(desc.key);
					if (this.sessionServerKeys.get(session.id) === desc.key) {
						this.sessionServerKeys.delete(session.id);
					}
					failedSlot.tunnel?.dispose();
					failedSlot.tunnel = undefined;
					if (failedSlot.child) {
						stopEngineWithFallback(failedSlot.child, 'SIGTERM', 1500);
						failedSlot.child = undefined;
					}
					this.disposeSlotRemote(failedSlot);
					failedSlot.endpoint = undefined;
				}
				throw error;
			}
			if (token.isCancellationRequested) {
				options?.abortSignal?.removeEventListener('abort', onCoordinatorAbort);
				releaseActiveTurn();
				return;
			}
			const url = new URL('/event', ep.url);
			url.searchParams.set('directory', session.cwd);
			response = await loopbackHttpOpenStream(url, {
				headers: {
					Authorization: `Basic ${Buffer.from(`aexus:${ep.password}`).toString('base64')}`,
				},
				signal: abort.signal,
			});
		} catch (error) {
			options?.abortSignal?.removeEventListener('abort', onCoordinatorAbort);
			releaseActiveTurn();
			if (token.isCancellationRequested || abort.signal.aborted) {
				return;
			}
			throw error;
		} finally {
			earlyCancel.dispose();
		}
		if (!response.ok || !response.body) {
			options?.abortSignal?.removeEventListener('abort', onCoordinatorAbort);
			releaseActiveTurn();
			try { response.close(); } catch { /* ignore */ }
			throw new Error(vscode.l10n.t('{0} could not open its response stream.', this.name));
		}
		let streamed = false;
		let promptDispatched = false;
		const work = createTurnWorkReporter(options, token, () => promptDispatched && !abort.signal.aborted);
		const parts = new Map<string, { type: string; length: number }>();
		const roles = new Map<string, string>();
		const reportedTools = new Set<string>();
		const reasoningText = new Map<string, string>();
		const emitReasoningDelta = (partId: string, delta: string): void => {
			if (!partId) { return; }
			reasoningText.set(partId, (reasoningText.get(partId) ?? '') + delta);
			if (delta) {
				work.progress();
				emitThinkingProgress(stream, delta, `${this.id}-thinking`);
			}
		};
		const emitReasoningSnapshot = (partId: string, text: string): void => {
			if (!partId) { return; }
			const previous = reasoningText.get(partId) ?? '';
			if (text.startsWith(previous)) {
				reasoningText.set(partId, text);
				if (text.length > previous.length) {
					work.progress();
					emitThinkingProgress(stream, text.slice(previous.length), `${this.id}-thinking`);
				}
			} else if (!previous.startsWith(text)) {
				reasoningText.set(partId, text);
				work.progress();
				emitThinkingProgress(stream, text, `${this.id}-thinking`);
			}
		};
		const requestedModelStr = options?.model && options.model !== 'default' ? options.model.trim() : undefined;
		const usageTracker = createTurnInterimUsageTracker(text, options?.onInterimUsage, {
			model: requestedModelStr,
		});
		const stepUsageAccumulator = createMultiStepTurnUsageAccumulator();
		const seenFailedPartIds = new Set<string>();
		const effectiveTimeoutMs = options?.timeoutMs ?? getConfiguredEngineTurnTimeoutMs();
		const turnDeadlineTimer = setTimeout(() => {
			if (!abort.signal.aborted) {
				void this.request(`/session/${encodeURIComponent(session.id)}/abort`, session.cwd, 'POST', undefined, undefined, desc.key, desc.identity, desc.autoApprove).catch(() => { });
				abort.abort(new Error(`${this.name} turn timed out after ${effectiveTimeoutMs}ms`));
			}
		}, effectiveTimeoutMs);
		turnDeadlineTimer.unref?.();
		const reader = response.body.getReader();
		const events = (async () => {
			const decoder = new TextDecoder();
			let buffer = '';
			while (!abort.signal.aborted) {
				const chunk = await reader.read();
				if (chunk.done) { break; }
				const decoded = decoder.decode(chunk.value, { stream: true });
				buffer += decoded.includes('\r') ? decoded.replace(/\r\n/g, '\n') : decoded;
				if (buffer.length > 32 * 1024 * 1024 && !buffer.includes('\n\n')) {
					buffer = '';
					continue;
				}
				let scanStart = 0;
				let end: number;
				while ((end = buffer.indexOf('\n\n', scanStart)) >= 0) {
					const packet = buffer.slice(scanStart, end);
					scanStart = end + 2;
					const raw = packet.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
					if (!raw) { continue; }
					let event: KiloEvent;
					try {
						event = JSON.parse(raw) as KiloEvent;
					} catch {
						continue;
					}
					const data = event.properties ?? event.data;
					if (event.type === 'session.created' && data?.info?.parentID) { this.changed.fire([this.session(data.info as KiloSession)]); }
					const sessionId = data?.sessionID ?? data?.part?.sessionID ?? data?.info?.sessionID;
					if (sessionId && this.belongsTo(sessionId, session.id)) {
						try { options?.onStreamActivity?.(); } catch { /* ignore */ }
					}
					if (sessionId && data?.info?.tokens && data.info.role !== 'user') {
						const infoModel = formatKiloModelId(data.info.providerID, data.info.modelID) ?? requestedModelStr;
						const usage = turnUsageFromKiloTokens(data.info.tokens, data.info.cost, infoModel);
						if (usage) {
							if (sessionId === session.id) {
								const aggregated = stepUsageAccumulator.recordStep(data.info.id || '__kilo_step', usage);
								const normalized = usageTracker.recordRealUsage(aggregated, { cumulativeAcrossThread: false });
								this.lastTurnUsageBySession.set(sessionId, normalized);
							} else {
								this.lastTurnUsageBySession.set(sessionId, usage);
							}
						}
					}
					if (data && sessionId && (event.type === 'permission.asked' || event.type === 'question.asked') && this.belongsTo(sessionId, session.id)) {
						const targetSession = this.knownSessions.get(sessionId) ?? session;
						const endWait = desc.autoApprove ? undefined : work.beginExternalWait();
						void this.answer(event, data, targetSession, token, desc.autoApprove, desc.key, desc.identity)
							.catch(() => { })
							.finally(endWait);
					}
					if (!data || sessionId !== session.id) { continue; }
					if (event.type === 'session.status' && data.status?.type === 'retry') { work.pause(); }
					if (event.type === 'message.updated' && data.info?.role) { roles.set(data.info.id, data.info.role); }
					if (event.type === 'message.part.updated' && data.part) {
						const previous = parts.get(data.part.id)?.length ?? 0;
						const length = data.part.text?.length ?? 0;
						if (data.part.type === 'text' && length > previous && !data.part.synthetic && roles.get(data.part.messageID!) === 'assistant') {
							work.progress();
						}
						parts.set(data.part.id, { type: data.part.type, length: Math.max(previous, length) });
						if (data.part.type === 'tool') {
							if (data.part.state?.status === 'error' || data.part.state?.status === 'failed') {
								const partKey = data.part.id || undefined;
								if (!partKey || !seenFailedPartIds.has(partKey)) {
									if (partKey) {
										seenFailedPartIds.add(partKey);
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
							this.reportToolProgress(stream, data.part, reportedTools, work);
						} else if (data.part.type === 'reasoning' && data.part.text) {
							emitReasoningSnapshot(data.part.id, data.part.text);
						}
					}
					if (event.type === 'message.part.delta' && data.field === 'text' && data.delta && roles.get(data.messageID!) === 'assistant') {
						const part = parts.get(data.partID!);
						if (part?.type === 'text') {
							part.length += data.delta.length;
							work.progress();
							streamed = true;
							stream.markdown(data.delta);
							usageTracker.recordStreamDelta(data.delta);
						} else if (part?.type === 'reasoning') {
							work.progress();
							emitReasoningDelta(data.partID!, data.delta);
							usageTracker.recordStreamDelta(data.delta, { skipToolErrorScan: true });
						}
					}
				}
				if (scanStart > 0) {
					buffer = buffer.slice(scanStart);
				}
			}
		})();
		void events.catch(() => { });
		const cancellation = token.onCancellationRequested(() => {
			void this.request(`/session/${encodeURIComponent(session.id)}/abort`, session.cwd, 'POST', undefined, undefined, desc.key, desc.identity, desc.autoApprove).catch(() => { });
			abort.abort();
		});
		try {
			stream.progress(vscode.l10n.t('{0} is working…', this.name));
			const messageParts = await this.messageParts(text, options?.attachments);
			const payloadBase: Record<string, unknown> = { parts: messageParts };
			const model = await this.resolveModel(options?.model, session.cwd, desc.key);
			if (model) {
				payloadBase.model = model;
			}
			const agent = await this.resolveMode(options?.mode, session.cwd, desc.key);
			if (agent) {
				payloadBase.agent = agent;
			}
			const effectiveModelId = formatKiloModelId(model?.providerID, model?.modelID)
				?? (options?.model && options.model !== 'default' ? options.model.trim() : undefined);
			const variant = this.resolveVariant(options?.thinking, effectiveModelId);
			if (variant) {
				payloadBase.variant = variant;
			}
			const recreateMissingKiloSession = async (): Promise<void> => {
				if (shouldPreserveSessionId(session)) {
					throw new Error(vscode.l10n.t('Cannot resume session {0}.', session.id));
				}
				const prevId = session.id;
				const created = this.session(await this.request<KiloSession>('/session', session.cwd, 'POST', {}, abort.signal, desc.key, desc.identity, desc.autoApprove));
				session.id = created.id;
				session.unmaterialized = false;
				session.provisional = false;
				this.knownSessions.delete(prevId);
				this.knownSessions.set(session.id, session);
				this.sessionServerKeys.delete(prevId);
				this.sessionServerKeys.set(session.id, desc.key);
			};
			const isMissingSessionFailure = (status: number | undefined, message: string): boolean =>
				status === 404 || /404|session[^\n]*not[ _-]?found|\bnot[ _-]?found\b|does not exist/i.test(message);

			let result: KiloMessage;
			try {
				promptDispatched = true;
				result = await this.request<KiloMessage>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'POST', payloadBase, abort.signal, desc.key, desc.identity, desc.autoApprove);
			} catch (err) {
				const status = (err as { httpStatus?: number } | undefined)?.httpStatus;
				const errText = err instanceof Error ? err.message : String(err);
				if (!streamed && !abort.signal.aborted && !token.isCancellationRequested && isMissingSessionFailure(status, errText)) {
					await recreateMissingKiloSession();
					result = await this.request<KiloMessage>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'POST', payloadBase, abort.signal, desc.key, desc.identity, desc.autoApprove);
				} else {
					const canDropModelOrVariant = payloadBase.model !== undefined || payloadBase.variant !== undefined;
					const isValidationRejection = status === 400 || status === 422;
					if (!canDropModelOrVariant || !isValidationRejection || streamed || abort.signal.aborted || token.isCancellationRequested) {
						if (err instanceof Error) {
							err.message = sanitizeSensitiveErrorText(err.message);
						}
						throw err;
					}
					// Retry once on pre-stream HTTP 400/422 validation rejection by dropping unsupported `variant`/`model`
					// while strictly preserving `agent` (never silently downgrading read-only `plan`/`architect` mode!).
					const fallbackPayload: Record<string, unknown> = {
						parts: messageParts,
						...(payloadBase.agent !== undefined ? { agent: payloadBase.agent } : {}),
					};
					result = await this.request<KiloMessage>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'POST', fallbackPayload, abort.signal, desc.key, desc.identity, desc.autoApprove);
				}
			}
			if (!result?.info) {
				return;
			}
			if (result.info.error && !streamed && !abort.signal.aborted && !token.isCancellationRequested) {
				const inlineErr = extractKiloMessageErrorText(result.info.error, '');
				if (inlineErr && isMissingSessionFailure(undefined, inlineErr)) {
					await recreateMissingKiloSession();
					result = await this.request<KiloMessage>(`/session/${encodeURIComponent(session.id)}/message`, session.cwd, 'POST', payloadBase, abort.signal, desc.key, desc.identity, desc.autoApprove);
					if (!result?.info) {
						return;
					}
				}
			}
			if (result.info.error) {
				throw new Error(extractKiloMessageErrorText(
					result.info.error,
					vscode.l10n.t('{0} could not complete this request.', this.name),
				));
			}
			for (const part of result.parts ?? []) {
				if (part.type === 'tool' && (part.state?.status === 'error' || part.state?.status === 'failed')) {
					const partKey = part.id || undefined;
					if (!partKey || !seenFailedPartIds.has(partKey)) {
						if (partKey) {
							seenFailedPartIds.add(partKey);
						}
						usageTracker.recordToolError();
					}
				}
			}
			if (result.info.tokens) {
				const resolvedModelStr = formatKiloModelId(result.info.providerID ?? model?.providerID, result.info.modelID ?? model?.modelID) ?? requestedModelStr;
				const resultUsage = turnUsageFromKiloTokens(result.info.tokens, result.info.cost, resolvedModelStr);
				if (resultUsage) {
					const aggregated = stepUsageAccumulator.recordStep(result.info.id || '__kilo_step', resultUsage);
					const normalized = usageTracker.recordRealUsage(aggregated, { cumulativeAcrossThread: false });
					this.lastTurnUsageBySession.set(session.id, normalized);
				}
			} else if (usageTracker.getToolErrorCount() > 0) {
				const prevUsage = this.lastTurnUsageBySession.get(session.id);
				if (prevUsage) {
					this.lastTurnUsageBySession.set(session.id, {
						...prevUsage,
						hadToolError: true,
						toolErrorCount: Math.max(prevUsage.toolErrorCount ?? 0, usageTracker.getToolErrorCount()),
					});
				}
			}
			if (!streamed) { for (const part of result.parts ?? []) { if (part.type === 'text' && part.text) { stream.markdown(part.text); } } }
		} finally {
			clearTimeout(turnDeadlineTimer);
			options?.abortSignal?.removeEventListener('abort', onCoordinatorAbort);
			cancellation.dispose();
			abort.abort();
			response.close();
			let cancelTimer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				reader.cancel().catch(() => { }),
				new Promise<void>(resolve => {
					cancelTimer = setTimeout(resolve, 250);
					cancelTimer.unref?.();
				}),
			]).finally(() => {
				if (cancelTimer !== undefined) {
					clearTimeout(cancelTimer);
				}
				releaseActiveTurn();
			});
		}
	}

	async rename(session: NativeSession, title: string, token: vscode.CancellationToken): Promise<void> {
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (session.unmaterialized) { throw new Error(vscode.l10n.t('This conversation has no native session yet.')); }
		const route = `/session/${encodeURIComponent(session.id)}`;
		const serverKey = this.sessionServerKeys.get(session.id) ?? SHARED_PURE_SERVER_KEY;
		const { signal, dispose } = this.cancellationSignal(token);
		try {
			await this.request(route, session.cwd, 'PATCH', { title }, signal, serverKey);
			const saved = await this.request<KiloSession>(route, session.cwd, 'GET', undefined, signal, serverKey);
			if (saved?.id !== session.id || saved.title !== title) {
				throw new Error(vscode.l10n.t('{0} did not save the conversation title.', this.name));
			}
			this.session(saved);
		} finally {
			dispose();
		}
	}

	async delete(session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		if (session.unmaterialized) {
			this.knownSessions.delete(session.id);
			return;
		}
		// Native deletion cascades to children, so only delete a verified leaf.
		if ((await this.children(session, token)).length) {
			throw new Error(vscode.l10n.t('{0} would also delete native child sessions. Delete those separately first.', this.name));
		}
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		const serverKey = this.sessionServerKeys.get(session.id) ?? SHARED_PURE_SERVER_KEY;
		const slot = this.servers.get(serverKey);
		const deleted = await this.request<boolean | undefined>(`/session/${encodeURIComponent(session.id)}`, session.cwd, 'DELETE', undefined, undefined, serverKey, slot?.identity, slot?.autoApprove);
		if (deleted === false) { throw new Error(vscode.l10n.t('{0} did not delete the conversation.', this.name)); }
		this.sessionServerKeys.delete(session.id);
		if (!isSharedPureServerKey(serverKey) && slot) {
			slot.tunnel?.dispose();
			slot.tunnel = undefined;
			if (slot.child) { stopEngineWithFallback(slot.child, 'SIGTERM', 1500); }
			if (this.remoteTarget && slot.remotePersistentId) {
				await terminateRemotePersistentSession(this.remoteTarget, slot.remotePersistentId, { killTree: true }).catch(() => undefined);
			}
			this.servers.delete(serverKey);
		}
		this.knownSessions.delete(session.id);
	}

	hibernateSession(nativeId: string): void {
		const serverKey = this.sessionServerKeys.get(nativeId) ?? SHARED_PURE_SERVER_KEY;
		const slot = this.servers.get(serverKey);
		if (slot && slot.activeTurns > 0) {
			return;
		}
		this.lastTurnUsageBySession.delete(nativeId);
		this.knownSessions.delete(nativeId);
		this.sessionServerKeys.delete(nativeId);
		if (slot && slot.activeTurns === 0) {
			const stillReferenced = [...this.sessionServerKeys.values()].includes(serverKey);
			if (!stillReferenced) {
				this.touchServerIdle(serverKey, SHARED_SERVER_HIBERNATE_TTL_MS);
			}
		}
	}

	dispose(): void {
		this.slotReaper.clear();
		this.changed.dispose();
		for (const key of [...this.servers.keys()]) {
			this.disposeServerSlot(key);
		}
		this.servers.clear();
		this.sessionServerKeys.clear();
		this.knownSessions.clear();
		this.lastTurnUsageBySession.clear();
	}
}

export class KiloRuntime extends SharedServerRuntime {
	readonly id = 'kilo';
	readonly name = 'Kilo Code';
	protected readonly envPrefix = 'KILO';

	async list(token: vscode.CancellationToken, _projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		if (!this.remoteTarget) {
			const localSessions = this.readLocalSqliteSessions(nativeId, 120);
			if (localSessions !== undefined && (!nativeId || localSessions.length > 0)) {
				return localSessions;
			}
		}
		const output = await capture(this.executable, ['session', 'list', '--all', '--format', 'json'], token, undefined, undefined, this.remoteTarget);
		if (!output.trim()) { return []; }
		return readJsonOutput<KiloSessionListItem[]>(output).filter(item => !nativeId || item.id === nativeId).map(item => {
			const entry: NativeSession = { id: item.id, cwd: item.directory, label: item.title, created: item.created, updated: item.updated };
			setBoundedMapEntry(this.knownSessions, entry.id, entry, 512);
			return entry;
		});
	}
}

export class OpenCodeRuntime extends SharedServerRuntime {
	readonly id = 'opencode';
	readonly name = 'OpenCode';
	protected readonly envPrefix = 'OPENCODE';

	async list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		if (token.isCancellationRequested) { return []; }
		if (!this.remoteTarget && !this.servers.get(SHARED_PURE_SERVER_KEY)?.endpoint) {
			const localSessions = this.readLocalSqliteSessions(nativeId, 120);
			if (localSessions !== undefined && (!nativeId || localSessions.length > 0)) {
				return localSessions;
			}
		}
		const sql = (limit: number) => 'SELECT id, directory, title, time_created AS created, time_updated AS updated, parent_id AS parentId FROM session WHERE time_archived IS NULL'
			+ (nativeId ? ` AND id = '${nativeId.replaceAll(`'`, `''`)}'` : ' AND parent_id IS NULL ORDER BY time_updated DESC LIMIT ' + limit);
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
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
			const pyOpenCode = [
				`import json, os, sqlite3, sys`,
				`target_cwds = set(json.loads(sys.argv[1]))`,
				`xdg = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")`,
				`db = os.path.join(xdg, "opencode", "opencode.db")`,
				`if not os.path.isfile(db): sys.exit(2)`,
				`def norm(p):`,
				`    p = os.path.normpath((p or "").strip())`,
				`    return p[:-1] if len(p) > 1 and p.endswith("/") else p`,
				`con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=3.0)`,
				`try:`,
				`    cur = con.cursor()`,
				`    rows = cur.execute(${JSON.stringify(sql(300))}).fetchall()`,
				`    out = []`,
				`    for sid, directory, title, created, updated, parent in rows:`,
				`        if not sid or not directory: continue`,
				`        if target_cwds and norm(str(directory)) not in target_cwds: continue`,
				`        out.append({"id": str(sid), "parentId": parent, "directory": str(directory), "title": str(title or ""), "created": int(created or 0), "updated": int(updated or 0)})`,
				`    print(json.dumps(out, ensure_ascii=False))`,
				`finally:`,
				`    con.close()`,
			].join('\n');
			const pyRes = await execRemoteShell(
				this.remoteTarget,
				`if command -v python3 >/dev/null 2>&1; then python3 -c ${posixQuote(pyOpenCode)} ${posixQuote(JSON.stringify(targetCwds))}; else exit 127; fi`,
				'',
				{ timeoutMs: 12_000, token },
			).catch(() => undefined);
			if (pyRes && pyRes.code === 0) {
				try {
					const items = JSON.parse(pyRes.stdout.toString('utf8').trim() || '[]') as KiloSessionListItem[];
					return items.map(item => {
						const entry: NativeSession = {
							id: item.id,
							parentId: item.parentId || undefined,
							cwd: item.directory,
							label: item.title || vscode.l10n.t('OpenCode Session {0}', item.id.slice(0, 8)),
							created: item.created,
							updated: item.updated,
						};
						this.knownSessions.set(entry.id, entry);
						return entry;
					});
				} catch { /* fall through to RPC / CLI */ }
			}
		}
		const hasLiveSharedServer = Boolean(this.servers.get(SHARED_PURE_SERVER_KEY)?.endpoint);
		if (!nativeId && hasLiveSharedServer) {
			try {
				const { signal, dispose } = this.cancellationSignal(token);
				try {
					const listCwd = projectCwd?.trim() || (this.remoteTarget ? (this.remoteTarget.remoteHome || (this.remoteTarget.os === 'windows' ? 'C:\\' : '/')) : os.homedir());
					const items = await this.request<KiloSession[]>('/experimental/session?roots=true&limit=200', listCwd, 'GET', undefined, signal);
					return items.map(item => this.session(item));
				} finally {
					dispose();
				}
			} catch { /* fall through to fast SQLite CLI query */ }
		}

		const output = await capture(this.executable, ['db', sql(120), '--format', 'json'], token, undefined, undefined, this.remoteTarget);
		return readJsonOutput<KiloSessionListItem[]>(output).map(item => {
			const entry: NativeSession = { id: item.id, parentId: item.parentId || undefined, cwd: item.directory, label: item.title || vscode.l10n.t('OpenCode Session {0}', item.id.slice(0, 8)), created: item.created, updated: item.updated };
			this.knownSessions.set(entry.id, entry);
			return entry;
		});
	}
}
