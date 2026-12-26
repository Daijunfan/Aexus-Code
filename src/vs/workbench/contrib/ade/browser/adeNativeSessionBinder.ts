/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { IAdeSessionsService, isGenericSessionTitle } from './adeSessionsService.js';

export const CODEX_EDITOR_VIEW_TYPE = 'chatgpt.conversationEditor';
export const CLAUDE_PANEL_VIEW_TYPE = 'mainThreadWebview-claudeVSCodePanel';

const CODEX_BIND_REQUEST_METHODS = new Set(['thread/start', 'thread/startAeon', 'thread/fork', 'thread/resume']);
const CODEX_IMMEDIATE_BIND_METHODS = new Set(['turn/start', 'turn/steer', 'thread/resume', 'thread/read']);
const PENDING_REQUEST_TTL_MS = 60_000;
const MAX_PENDING_REQUESTS = 64;
const PASSIVE_STREAMING_STALE_MS = 10 * 60 * 1000;
const TITLE_RETRY_DELAY_MS = 5_000;

const CODEX_STREAM_START_METHODS = new Set(['turn/start', 'turn/steer']);
const CODEX_STREAM_END_NOTIFICATIONS = new Set(['turn/completed', 'turn/failed', 'turn/aborted', 'turn/interrupted']);
const CLAUDE_ACTIVE_STATES = new Set(['running', 'working', 'streaming', 'pending_permission', 'busy', 'thinking', 'tool_use']);
const CLAUDE_IDLE_STATES = new Set(['idle', 'completed', 'done', 'stopped', 'ready', 'error', 'cancelled', 'aborted']);

const passiveStreamingInputs = new WeakMap<WebviewInput, number>();
const passiveStreamingResources = new Map<string, number>();

function setInputStreaming(input: WebviewInput, resource: URI | undefined, streaming: boolean): void {
	const now = Date.now();
	if (streaming) {
		passiveStreamingInputs.set(input, now);
		if (resource) {
			passiveStreamingResources.set(resource.toString(), now);
		}
	} else {
		passiveStreamingInputs.delete(input);
		if (resource) {
			passiveStreamingResources.delete(resource.toString());
		}
	}
}

export function isNativeWebviewStreaming(input: unknown): boolean {
	if (!(input instanceof WebviewInput)) {
		return false;
	}
	const ts = passiveStreamingInputs.get(input);
	if (ts !== undefined) {
		if (Date.now() - ts < PASSIVE_STREAMING_STALE_MS) {
			return true;
		}
		passiveStreamingInputs.delete(input);
	}
	if (input.agentSessionResource) {
		return isNativeSessionResourceStreaming(input.agentSessionResource);
	}
	return false;
}

export function isNativeSessionResourceStreaming(resource: URI | string | undefined): boolean {
	if (!resource) {
		return false;
	}
	const key = typeof resource === 'string' ? resource : resource.toString();
	const ts = passiveStreamingResources.get(key);
	if (ts === undefined) {
		return false;
	}
	if (Date.now() - ts < PASSIVE_STREAMING_STALE_MS) {
		return true;
	}
	passiveStreamingResources.delete(key);
	return false;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;

function isUuid(value: unknown): value is string {
	return typeof value === 'string' && UUID_RE.test(value.trim());
}

function isSafeSessionId(value: unknown): value is string {
	return typeof value === 'string' && SAFE_SESSION_ID_RE.test(value.trim());
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function extractClaudeSessionIdFromState(rawState: string | undefined): string | undefined {
	if (!rawState) {
		return undefined;
	}
	try {
		const parsed = asRecord(JSON.parse(rawState));
		if (!parsed) {
			return undefined;
		}
		const candidate = parsed.sessionID ?? parsed.sessionId;
		return isSafeSessionId(candidate) ? candidate.trim() : undefined;
	} catch {
		return undefined;
	}
}

export function extractCodexThreadIdFromState(rawState: string | undefined): string | undefined {
	if (!rawState) {
		return undefined;
	}
	try {
		const parsed = asRecord(JSON.parse(rawState));
		if (!parsed) {
			return undefined;
		}
		const thread = asRecord(parsed.thread);
		const candidate = parsed.threadId
			?? parsed.threadID
			?? parsed.conversationId
			?? parsed.conversationID
			?? parsed.activeThreadId
			?? parsed.currentThreadId
			?? thread?.id;
		return isUuid(candidate) ? candidate.trim() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Passive, read-only observer for third-party native agent webview tabs (Codex & Claude).
 *
 * Binds blank `/extension/panel/new` Codex tabs and unbound Claude webview panels to their
 * concrete `aexus-<engine>:/<id>` session resource as soon as the thread/session ID is
 * established, and propagates in-webview renames immediately to `IAdeSessionsService`.
 */
export class AdeNativeSessionBinder extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeNativeSessionBinder';

	private readonly tracked = new Map<WebviewInput, DisposableStore>();
	private readonly pendingTitleRetries = new Map<WebviewInput, IDisposable>();

	constructor(
		@IEditorService private readonly editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
	) {
		super();

		this._register(this.editors.onDidEditorsChange(() => this.scanAllEditors()));
		this._register(this.editors.onDidVisibleEditorsChange(() => this.scanAllEditors()));
		this._register(this.groups.onDidAddGroup(() => this.scanAllEditors()));
		this.scanAllEditors();
	}

	override dispose(): void {
		for (const retry of this.pendingTitleRetries.values()) {
			retry.dispose();
		}
		this.pendingTitleRetries.clear();
		for (const store of this.tracked.values()) {
			store.dispose();
		}
		this.tracked.clear();
		super.dispose();
	}

	private scanAllEditors(): void {
		const activeInputs = new Set<WebviewInput>();
		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				if (editor instanceof WebviewInput && (editor.viewType === CODEX_EDITOR_VIEW_TYPE || editor.viewType === CLAUDE_PANEL_VIEW_TYPE)) {
					activeInputs.add(editor);
					if (!this.tracked.has(editor)) {
						this.attach(editor);
					}
				}
			}
		}
		for (const [input, store] of [...this.tracked.entries()]) {
			if (!activeInputs.has(input) || input.isDisposed()) {
				this.clearTitleRetry(input);
				store.dispose();
				this.tracked.delete(input);
			}
		}
	}

	private clearTitleRetry(input: WebviewInput): void {
		const retry = this.pendingTitleRetries.get(input);
		if (retry) {
			this.pendingTitleRetries.delete(input);
			retry.dispose();
		}
	}

	private scheduleTitleRetry(input: WebviewInput, resource: URI): void {
		this.clearTitleRetry(input);
		const scheduler = new RunOnceScheduler(() => {
			if (this.pendingTitleRetries.get(input) === scheduler) {
				this.pendingTitleRetries.delete(input);
			}
			scheduler.dispose();
			if (this._store.isDisposed || input.isDisposed()) {
				return;
			}
			if (!input.agentSessionResource || !isEqual(input.agentSessionResource, resource)) {
				return;
			}
			const current = this.sessions.getSessionTitle?.(resource);
			if (!current || isGenericSessionTitle(current)) {
				void this.sessions.refreshSessionTitle?.(resource);
			}
		}, TITLE_RETRY_DELAY_MS);
		this.pendingTitleRetries.set(input, scheduler);
		scheduler.schedule();
	}

	private bindInput(input: WebviewInput, resource: URI): void {
		if (input.isDisposed()) {
			return;
		}
		const alreadyBound = Boolean(input.agentSessionResource && isEqual(input.agentSessionResource, resource));
		if (!alreadyBound) {
			input.agentSessionResource = resource;
		}
		const title = this.sessions.getSessionTitle?.(resource);
		if (title && !isGenericSessionTitle(title)) {
			this.clearTitleRetry(input);
			input.setTitleOverride(title);
		} else if (!alreadyBound) {
			const fallbackName = this.sessions.getEngineName?.(resource.scheme)
				|| (resource.scheme === 'aexus-codex' ? 'Codex' : undefined);
			input.setTitleOverride(fallbackName);
			void this.sessions.refreshSessionTitle?.(resource);
			this.scheduleTitleRetry(input, resource);
		}
		if (!alreadyBound) {
			this.sessions.notifySessionBound?.(resource);
			this.sessions.syncTitles?.();
		}
	}

	private setStreaming(input: WebviewInput, resource: URI | undefined, streaming: boolean): void {
		setInputStreaming(input, resource, streaming);
		if (resource) {
			this.sessions.setPassiveStreaming?.(resource, streaming);
		}
	}

	private attach(input: WebviewInput): void {
		const store = new DisposableStore();
		this.tracked.set(input, store);
		store.add(input.onWillDispose(() => {
			this.clearTitleRetry(input);
			this.setStreaming(input, input.agentSessionResource, false);
			if (this.tracked.get(input) === store) {
				this.tracked.delete(input);
			}
			store.dispose();
		}));

		if (input.viewType === CODEX_EDITOR_VIEW_TYPE) {
			this.attachCodex(input, store);
		} else if (input.viewType === CLAUDE_PANEL_VIEW_TYPE) {
			this.attachClaude(input, store);
		}
	}

	private attachCodex(input: WebviewInput, store: DisposableStore): void {
		const pendingRequests = new Map<string, number>();

		const bindFromState = (rawState: string | undefined) => {
			const stateId = extractCodexThreadIdFromState(rawState);
			if (stateId && !input.agentSessionResource) {
				this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + stateId }));
			}
		};
		bindFromState(input.webview.state);
		store.add(input.webview.onDidUpdateState(state => bindFromState(state)));

		const prunePending = (now: number) => {
			for (const [key, ts] of pendingRequests) {
				if (now - ts > PENDING_REQUEST_TTL_MS) {
					pendingRequests.delete(key);
				}
			}
			while (pendingRequests.size > MAX_PENDING_REQUESTS) {
				const oldest = pendingRequests.keys().next().value;
				if (oldest === undefined) {
					break;
				}
				pendingRequests.delete(oldest);
			}
		};

		store.add(input.webview.onMessage(({ message }) => {
			const msg = asRecord(message);
			if (!msg || msg.type !== 'mcp-request') {
				return;
			}
			const req = asRecord(msg.request) ?? msg;
			const method = typeof req.method === 'string' ? req.method : undefined;
			const params = asRecord(req.params);
			if (!method) {
				return;
			}
			if (CODEX_BIND_REQUEST_METHODS.has(method) && (typeof req.id === 'string' || typeof req.id === 'number')) {
				const now = Date.now();
				prunePending(now);
				pendingRequests.set(String(req.id), now);
			}
			if (CODEX_IMMEDIATE_BIND_METHODS.has(method) && isUuid(params?.threadId)) {
				this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + params.threadId.trim() }));
			}
			if (CODEX_STREAM_START_METHODS.has(method)) {
				const targetRes = isUuid(params?.threadId)
					? URI.from({ scheme: 'aexus-codex', path: '/' + params.threadId.trim() })
					: input.agentSessionResource;
				this.setStreaming(input, targetRes, true);
			}
			if (method === 'thread/name/set' && isUuid(params?.threadId)) {
				const rawName = typeof params.name === 'string' ? params.name : (typeof params.threadName === 'string' ? params.threadName : undefined);
				const trimmed = rawName?.trim();
				if (trimmed) {
					this.sessions.applyExternalTitleUpdate?.(
						URI.from({ scheme: 'aexus-codex', path: '/' + params.threadId.trim() }),
						trimmed,
						true,
					);
				}
			}
		}));

		store.add(input.webview.onDidPostMessage(raw => {
			const msg = asRecord(raw);
			if (!msg) {
				return;
			}
			if (msg.type === 'mcp-response') {
				const body = asRecord(msg.message) ?? asRecord(msg.response) ?? msg;
				const id = (typeof body.id === 'string' || typeof body.id === 'number') ? String(body.id) : undefined;
				if (!id || !pendingRequests.has(id)) {
					return;
				}
				const sentAt = pendingRequests.get(id)!;
				pendingRequests.delete(id);
				if (Date.now() - sentAt > PENDING_REQUEST_TTL_MS) {
					return;
				}
				const result = asRecord(body.result);
				const thread = asRecord(result?.thread);
				const threadId = thread?.id ?? result?.threadId;
				if (isUuid(threadId)) {
					const resource = URI.from({ scheme: 'aexus-codex', path: '/' + threadId.trim() });
					const rawTitle = typeof thread?.name === 'string'
						? thread.name
						: typeof thread?.title === 'string'
							? thread.title
							: typeof result?.title === 'string'
								? result.title
								: typeof result?.name === 'string'
									? result.name
									: undefined;
					const trimmedTitle = rawTitle?.trim();
					if (trimmedTitle && !isGenericSessionTitle(trimmedTitle)) {
						this.sessions.applyExternalTitleUpdate?.(resource, trimmedTitle, false);
					}
					this.bindInput(input, resource);
				}
				return;
			}
			if (msg.type === 'mcp-notification') {
				// Never bind on broadcast `thread/started` (shared across all Codex tabs).
				const notif = asRecord(msg.message) ?? asRecord(msg.payload) ?? msg;
				const method = typeof notif.method === 'string' ? notif.method : (typeof msg.method === 'string' ? msg.method : undefined);
				const params = asRecord(notif.params) ?? asRecord(msg.params);
				if (method === 'turn/started') {
					const tid = params?.threadId;
					const threadRes = isUuid(tid) ? URI.from({ scheme: 'aexus-codex', path: '/' + tid.trim() }) : undefined;
					if (threadRes) {
						passiveStreamingResources.set(threadRes.toString(), Date.now());
						this.sessions.setPassiveStreaming?.(threadRes, true);
						if (input.agentSessionResource && isEqual(input.agentSessionResource, threadRes)) {
							passiveStreamingInputs.set(input, Date.now());
						}
					}
					return;
				}
				if (method && CODEX_STREAM_END_NOTIFICATIONS.has(method)) {
					const tid = params?.threadId;
					const threadRes = isUuid(tid) ? URI.from({ scheme: 'aexus-codex', path: '/' + tid.trim() }) : undefined;
					if (threadRes) {
						passiveStreamingResources.delete(threadRes.toString());
						this.sessions.setPassiveStreaming?.(threadRes, false);
						if (input.agentSessionResource && isEqual(input.agentSessionResource, threadRes)) {
							passiveStreamingInputs.delete(input);
						}
					}
					return;
				}
				if (method !== 'thread/name/updated') {
					return;
				}
				if (!isUuid(params?.threadId)) {
					return;
				}
				const rawName = typeof params.threadName === 'string' ? params.threadName : (typeof params.name === 'string' ? params.name : undefined);
				const trimmed = rawName?.trim();
				if (trimmed) {
					this.sessions.applyExternalTitleUpdate?.(
						URI.from({ scheme: 'aexus-codex', path: '/' + params.threadId.trim() }),
						trimmed,
						true,
					);
				}
			}
		}));
	}

	private attachClaude(input: WebviewInput, store: DisposableStore): void {
		let confirmed = false;

		const bindFromState = (rawState: string | undefined) => {
			const stateId = extractClaudeSessionIdFromState(rawState);
			if (stateId && !input.agentSessionResource) {
				this.bindInput(input, URI.from({ scheme: 'aexus-claude', path: '/' + stateId }));
			}
		};

		bindFromState(input.webview.state);
		store.add(input.webview.onDidUpdateState(state => bindFromState(state)));

		store.add(input.webview.onMessage(({ message }) => {
			const msg = asRecord(message);
			if (!msg) {
				return;
			}
			const req = asRecord(msg.request) ?? msg;
			const reqType = typeof req.type === 'string' ? req.type : undefined;
			if (reqType === 'update_session_state') {
				if (req.panelNoLongerHosts === true || req.isFarewell === true) {
					this.setStreaming(input, input.agentSessionResource, false);
					return;
				}
				const rawId = req.sessionId ?? req.sessionID;
				const targetResource = isSafeSessionId(rawId) ? URI.from({ scheme: 'aexus-claude', path: '/' + rawId.trim() }) : input.agentSessionResource;
				const rawState = typeof req.state === 'string'
					? req.state
					: typeof req.status === 'string'
						? req.status
						: typeof req.sessionState === 'string'
							? req.sessionState
							: typeof req.runState === 'string'
								? req.runState
								: undefined;
				const normState = rawState?.trim().toLowerCase();
				if (req.isStreaming === true || req.isRunning === true || req.busy === true || (normState && CLAUDE_ACTIVE_STATES.has(normState))) {
					this.setStreaming(input, targetResource, true);
				} else if (req.isStreaming === false || req.isRunning === false || req.busy === false || (normState && CLAUDE_IDLE_STATES.has(normState))) {
					this.setStreaming(input, targetResource, false);
				}
				if (!isSafeSessionId(rawId) || !targetResource) {
					return;
				}
				const idConfirmed = req.idConfirmed === true;
				const idFromList = req.idFromList === true;
				// Allow initial bind, or rebind when confirmed/selected from list (or if previous bind was unconfirmed).
				if (!input.agentSessionResource || idConfirmed || idFromList || !confirmed) {
					if (idConfirmed) {
						confirmed = true;
					}
					this.bindInput(input, targetResource);
				}
				return;
			}
			if (reqType === 'rename_session') {
				const rawId = req.sessionId ?? req.sessionID;
				const title = typeof req.title === 'string' ? req.title.trim() : '';
				if (isSafeSessionId(rawId) && title) {
					this.sessions.applyExternalTitleUpdate?.(
						URI.from({ scheme: 'aexus-claude', path: '/' + rawId.trim() }),
						title,
						true,
					);
				}
			}
		}));
	}
}
