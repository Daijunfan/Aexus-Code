/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import type { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { cancelPendingCodexNavigation, clearCodexWebviewNavigation, clearProvisionalDraftEditor, ensureCodexWebviewReadinessTracked } from './adeNativeEditor.js';
import type { AdeExtensionWebviewEditorInput } from './adeSessionEditor.js';
import { IAdeSessionsService, isGenericSessionTitle, schedulePassiveStreamingPrune } from './adeSessionsService.js';

export const CODEX_EDITOR_VIEW_TYPE = 'chatgpt.conversationEditor';
export const CLAUDE_PANEL_VIEW_TYPE = 'mainThreadWebview-claudeVSCodePanel';

const CODEX_BIND_REQUEST_METHODS = new Set(['thread/start', 'thread/startAeon', 'thread/fork', 'thread/resume']);
const CODEX_MULTI_THREAD_METHODS = new Set(['thread/list', 'thread/archive', 'thread/unarchive', 'thread/search', 'thread/delete']);
const CODEX_DIRECT_CONVERSATION_MESSAGE_TYPES = new Set(['show-diff', 'show-plan-summary', 'update-diff-if-open']);
const CODEX_CHUNK_INSPECT_MAX_BYTES = 16_384;
const PENDING_REQUEST_TTL_MS = 60_000;
const MAX_PENDING_REQUESTS = 64;
const PASSIVE_STREAMING_STALE_MS = 3 * 60 * 1000;
const TITLE_RETRY_DELAYS_MS = [5_000, 10_000] as const; // Retries at +5s and +15s after bind
const CODEX_RECOVERY_COOLDOWN_MS = 15_000;
const CODEX_RECOVERY_WINDOW_MS = 60_000;
const CODEX_RECOVERY_MAX_PER_WINDOW = 2;

export function isCodexStartupErrorHtml(html: string | undefined): boolean {
	if (typeof html !== 'string' || !html) {
		return false;
	}
	return html.includes('<title>Codex could not start</title>')
		|| (html.includes('Codex could not start') && html.includes('could not start its user interface'));
}

const CODEX_CAPN_TURN_BIND_METHODS = new Set([
	'startTurn',
	'startTurnWithOutcome',
	'sendFollowUpMessage',
	'editLastUserTurn',
	'startEmptyTurn',
	'interruptConversation',
	'interruptConversationWithOutcome',
	'compactThread',
]);
const CODEX_CAPN_STREAM_START_METHODS = new Set([
	'startTurn',
	'startTurnWithOutcome',
	'sendFollowUpMessage',
	'editLastUserTurn',
	'startConversation',
]);
const CODEX_CAPN_STREAM_END_METHODS = new Set([
	'interruptConversation',
	'interruptConversationWithOutcome',
]);
const CODEX_CAPN_TITLE_SET_METHODS = new Set([
	'setThreadTitle',
	'setThreadTitleWithResult',
]);

export function isCodexSingleThreadMethod(method: string): boolean {
	if (CODEX_MULTI_THREAD_METHODS.has(method)) {
		return false;
	}
	return method.startsWith('thread/') || method.startsWith('turn/');
}

const CODEX_STREAM_START_METHODS = new Set(['turn/start', 'turn/steer']);
const CODEX_STREAM_END_NOTIFICATIONS = new Set(['turn/completed', 'turn/failed', 'turn/aborted', 'turn/interrupted']);
const CLAUDE_ACTIVE_STATES = new Set(['running', 'working', 'streaming', 'pending_permission', 'busy', 'thinking', 'tool_use']);
const CLAUDE_IDLE_STATES = new Set(['idle', 'completed', 'done', 'stopped', 'ready', 'error', 'cancelled', 'aborted']);

const lastSend = new WeakMap<WebviewInput, number>();

export function getLastWebviewInteractionAt(editor: EditorInput): number | undefined {
	if (editor instanceof WebviewInput) {
		const sent = lastSend.get(editor);
		const interaction = editor.webview.lastInteractionAt;
		return sent === undefined ? interaction : Math.max(sent, interaction ?? 0);
	}
	if (editor.typeId === 'workbench.input.adeExtensionWebview') {
		return (editor as AdeExtensionWebviewEditorInput).surface.overlay?.lastInteractionAt;
	}
	return undefined;
}

const passiveStreamingInputs = new WeakMap<WebviewInput, number>();
const passiveStreamingResources = new Map<string, number>();

function setInputStreaming(input: WebviewInput, resource: URI | undefined, streaming: boolean): void {
	const now = Date.now();
	if (streaming) {
		// Outgoing turn requests arrive here. Broadcast notifications update
		// streaming state separately and must not count as user interaction.
		lastSend.set(input, now);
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

export interface ICodexCapnRpcCall {
	readonly method: string;
	readonly args: readonly unknown[];
}

function unwrapCapnArgs(rawArgs: unknown): unknown[] {
	let args: unknown = rawArgs;
	// Unwrap Cap'n Web's [[...args]] double-wrapped array literal escape (up to 2 layers).
	for (let unwrap = 0; unwrap < 2; unwrap++) {
		if (Array.isArray(args) && args.length === 1 && Array.isArray(args[0])) {
			args = args[0];
		}
	}
	return Array.isArray(args) ? args : [];
}

function extractCapnConversationIdArg(arg0: unknown): string | undefined {
	if (isUuid(arg0)) {
		return arg0.trim();
	}
	const rec = asRecord(arg0);
	const cid = rec?.conversationId ?? rec?.threadId;
	return isUuid(cid) ? cid.trim() : undefined;
}

export function extractCodexCapnRpcCall(raw: unknown): ICodexCapnRpcCall | undefined {
	let root: unknown = raw;
	if (typeof root === 'string') {
		try {
			root = JSON.parse(root);
		} catch {
			return undefined;
		}
	}

	let visited = 0;
	const walk = (node: unknown, depth: number): ICodexCapnRpcCall | undefined => {
		if (depth > 6 || visited >= 64 || node === null || node === undefined || typeof node !== 'object') {
			return undefined;
		}
		visited++;

		if (Array.isArray(node)) {
			// Real Cap'n Web pipeline wire frame: ["pipeline", importId, [methodName], [[...args]]]
			if (node[0] === 'pipeline' && Array.isArray(node[2]) && node[2].length > 0) {
				const method = node[2][node[2].length - 1];
				if (typeof method === 'string' && method.length > 0) {
					return { method, args: unwrapCapnArgs(node[3]) };
				}
			}
			// Envelopes: ["push", ["pipeline", ...]] or ["stream", ["pipeline", ...]]
			if ((node[0] === 'push' || node[0] === 'stream') && Array.isArray(node[1])) {
				return walk(node[1], depth + 1);
			}
			for (const item of node) {
				const found = walk(item, depth + 1);
				if (found) {
					return found;
				}
			}
			return undefined;
		}

		const rec = node as Record<string, unknown>;
		const method = typeof rec.method === 'string' ? rec.method : typeof rec.name === 'string' ? rec.name : undefined;
		if (method) {
			const args = Array.isArray(rec.args)
				? unwrapCapnArgs(rec.args)
				: Array.isArray(rec.params)
					? unwrapCapnArgs(rec.params)
					: [rec];
			return { method, args };
		}
		for (const val of Object.values(rec)) {
			const found = walk(val, depth + 1);
			if (found) {
				return found;
			}
		}
		return undefined;
	};

	return walk(root, 0);
}

export function extractCodexCapnRpcCreatedConversationId(raw: unknown): string | undefined {
	let root: unknown = raw;
	if (typeof root === 'string') {
		if (!root.includes('"resolve"') || !root.includes('"created"')) {
			return undefined;
		}
		try {
			root = JSON.parse(root);
		} catch {
			return undefined;
		}
	}
	if (!Array.isArray(root) || root[0] !== 'resolve' || root.length < 3) {
		return undefined;
	}
	const result = asRecord(root[2]);
	if (!result || result.status !== 'created') {
		return undefined;
	}
	const cid = result.conversationId ?? result.threadId;
	return isUuid(cid) ? cid.trim() : undefined;
}

export function extractCodexPresentedConversationId(raw: unknown): string | undefined {
	const extractFromArgList = (args: readonly unknown[]): string | undefined => {
		for (let i = 0; i < args.length; i++) {
			const candidate = args[i];
			if (isUuid(candidate)) {
				const presented = args[i + 1];
				if (presented === true) {
					return candidate.trim();
				}
				if (presented === false) {
					return undefined;
				}
			}
		}
		const rec = asRecord(args[0]);
		if (rec) {
			const cid = rec.conversationId ?? rec.threadId;
			if (isUuid(cid)) {
				return rec.presented === true ? cid.trim() : undefined;
			}
		}
		return undefined;
	};

	const call = extractCodexCapnRpcCall(raw);
	if (call) {
		return call.method === 'setConversationPresented' ? extractFromArgList(call.args) : undefined;
	}

	if (typeof raw === 'string' && raw.includes('setConversationPresented')) {
		// Fall back to bounded regex extraction on partially serialized Cap'n RPC frames.
		const match = /"setConversationPresented"[\s\S]{0,160}?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"\s*,\s*(true|false)/i.exec(raw);
		return match && match[2].toLowerCase() === 'true' ? match[1] : undefined;
	}

	return undefined;
}

function extractChunkedTokensMcpResponseHint(
	tokens: readonly unknown[],
	pendingRequests: ReadonlyMap<string, number>,
): { readonly id: string; readonly threadId: string; readonly title?: string } | undefined {
	if (tokens.length === 0 || pendingRequests.size === 0) {
		return undefined;
	}
	const limit = Math.min(tokens.length, 256);
	let isMcpResponse = false;
	let responseId: string | undefined;
	let threadId: string | undefined;
	let title: string | undefined;
	let pendingKey: string | undefined;
	let threadDepth: number | undefined;
	let depth = 0;

	for (let i = 0; i < limit; i++) {
		const tok = asRecord(tokens[i]);
		if (!tok || typeof tok.type !== 'string') {
			continue;
		}
		if (tok.type === 'key' && typeof tok.value === 'string') {
			pendingKey = tok.value;
			continue;
		}
		if (tok.type === 'object-start' || tok.type === 'array-start') {
			depth++;
			if (pendingKey === 'thread' && tok.type === 'object-start' && threadDepth === undefined) {
				threadDepth = depth;
			}
			pendingKey = undefined;
			continue;
		}
		if (tok.type === 'container-end') {
			if (threadDepth !== undefined && depth === threadDepth) {
				threadDepth = undefined;
			}
			depth = Math.max(0, depth - 1);
			pendingKey = undefined;
			continue;
		}
		if (tok.type === 'value' && pendingKey !== undefined) {
			const k = pendingKey;
			pendingKey = undefined;
			const v = tok.value;
			if (k === 'type' && v === 'mcp-response') {
				isMcpResponse = true;
			} else if (k === 'id' && threadDepth === undefined && !responseId && (typeof v === 'string' || typeof v === 'number')) {
				const candidate = String(v);
				if (pendingRequests.has(candidate)) {
					responseId = candidate;
				}
			} else if (((k === 'id' && threadDepth !== undefined) || k === 'threadId' || k === 'conversationId') && !threadId && isUuid(v)) {
				threadId = v.trim();
			} else if ((k === 'name' || k === 'title') && !title && typeof v === 'string') {
				const trimmed = v.trim();
				if (trimmed) {
					title = trimmed;
				}
			}
		}
	}

	if (!isMcpResponse || !responseId || !threadId) {
		return undefined;
	}
	return { id: responseId, threadId, title };
}

function extractChunkedMcpResponseHint(
	rawChunkText: string,
	pendingRequests: ReadonlyMap<string, number>,
): { readonly id: string; readonly threadId: string; readonly title?: string } | undefined {
	if (!rawChunkText || pendingRequests.size === 0) {
		return undefined;
	}
	const head = rawChunkText.length > CODEX_CHUNK_INSPECT_MAX_BYTES
		? rawChunkText.slice(0, CODEX_CHUNK_INSPECT_MAX_BYTES)
		: rawChunkText;
	if (!head.includes('mcp-response') && !head.includes('"result"')) {
		return undefined;
	}
	try {
		const parsed = asRecord(JSON.parse(head));
		if (parsed && parsed.type === 'mcp-response') {
			const body = asRecord(parsed.message) ?? asRecord(parsed.response) ?? parsed;
			const id = (typeof body.id === 'string' || typeof body.id === 'number') ? String(body.id) : undefined;
			if (!id || !pendingRequests.has(id)) {
				return undefined;
			}
			const result = asRecord(body.result);
			const thread = asRecord(result?.thread);
			const threadId = thread?.id ?? result?.threadId;
			if (!isUuid(threadId)) {
				return undefined;
			}
			const title = typeof thread?.name === 'string'
				? thread.name
				: typeof thread?.title === 'string'
					? thread.title
					: typeof result?.title === 'string'
						? result.title
						: typeof result?.name === 'string'
							? result.name
							: undefined;
			return { id, threadId: threadId.trim(), title: title?.trim() || undefined };
		}
	} catch {
		// Multi-chunk truncated JSON prefix: inspect bounded header fields safely without buffering full payload.
	}

	const idMatch = /"id"\s*:\s*(?:"([^"\\]+)"|(\d+))/.exec(head);
	const id = idMatch?.[1] ?? idMatch?.[2];
	if (!id || !pendingRequests.has(id)) {
		return undefined;
	}
	const threadMatch = /"thread"\s*:\s*\{[^{}]{0,512}"id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(head)
		?? /"(?:threadId|conversationId)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(head);
	if (!threadMatch?.[1]) {
		return undefined;
	}
	const titleMatch = /"(?:name|title)"\s*:\s*"((?:[^"\\]|\\.){1,160})"/.exec(head);
	let title: string | undefined;
	if (titleMatch?.[1]) {
		try {
			title = JSON.parse(`"${titleMatch[1]}"`) as string;
		} catch {
			title = titleMatch[1];
		}
	}
	return { id, threadId: threadMatch[1], title: title?.trim() || undefined };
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
	private readonly inFlightRecoveries = new WeakSet<WebviewInput>();
	private readonly recoveryHistory = new Map<string, number[]>();

	constructor(
		@IEditorService private readonly editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
	) {
		super();

		this._register(schedulePassiveStreamingPrune(passiveStreamingResources, PASSIVE_STREAMING_STALE_MS));
		this._register(this.editors.onDidEditorsChange(() => this.scanAllEditors()));
		this._register(this.editors.onDidVisibleEditorsChange(() => {
			this.scanAllEditors();
			this.checkVisibleCodexStartupErrors();
		}));
		if (this.editors.onDidActiveEditorChange) {
			this._register(this.editors.onDidActiveEditorChange(() => {
				this.scanAllEditors();
				this.checkVisibleCodexStartupErrors();
			}));
		}
		if (this.groups.onDidChangeActiveGroup) {
			this._register(this.groups.onDidChangeActiveGroup(() => {
				this.scanAllEditors();
				this.checkVisibleCodexStartupErrors();
			}));
		}
		this._register(this.groups.onDidAddGroup(() => this.scanAllEditors()));
		this.scanAllEditors();
		this.checkVisibleCodexStartupErrors();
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

	private scheduleTitleRetry(input: WebviewInput, resource: URI, step = 0): void {
		this.clearTitleRetry(input);
		if (step >= TITLE_RETRY_DELAYS_MS.length) {
			return;
		}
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
			if (current && !isGenericSessionTitle(current)) {
				input.setTitleOverride(current);
				return;
			}
			const refreshPromise = this.sessions.refreshSessionTitle?.(resource);
			const nextStep = step + 1;
			if (nextStep < TITLE_RETRY_DELAYS_MS.length) {
				void Promise.resolve(refreshPromise).then(resolved => {
					if (this._store.isDisposed || input.isDisposed()) {
						return;
					}
					if (!input.agentSessionResource || !isEqual(input.agentSessionResource, resource)) {
						return;
					}
					const latest = resolved ?? this.sessions.getSessionTitle?.(resource);
					if (latest && !isGenericSessionTitle(latest)) {
						input.setTitleOverride(latest);
					} else {
						this.scheduleTitleRetry(input, resource, nextStep);
					}
				}).catch(() => { /* ignore */ });
			}
		}, TITLE_RETRY_DELAYS_MS[step]);
		this.pendingTitleRetries.set(input, scheduler);
		scheduler.schedule();
	}

	private bindInput(input: WebviewInput, resource: URI): void {
		if (input.isDisposed()) {
			return;
		}
		clearProvisionalDraftEditor(input);
		const previousKey = input.agentSessionResource?.toString()
			?? (input.viewType === CODEX_EDITOR_VIEW_TYPE
				&& input.resource?.scheme === 'openai-codex'
				&& input.resource.authority === 'route'
				&& input.resource.path.startsWith('/local/')
				? `aexus-codex:${input.resource.path.slice('/local'.length)}`
				: undefined);
		const alreadyBound = Boolean(input.agentSessionResource && isEqual(input.agentSessionResource, resource));
		if (input.viewType === CODEX_EDITOR_VIEW_TYPE) {
			if (previousKey && previousKey !== resource.toString()) {
				cancelPendingCodexNavigation(input.webview);
			} else {
				cancelPendingCodexNavigation(input.webview, resource);
			}
		}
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

	private findVisibleActiveGroup(input: WebviewInput): IEditorGroup | undefined {
		for (const group of this.groups.groups) {
			const pageHidden = Boolean((group as { readonly pageHidden?: boolean }).pageHidden);
			if (!pageHidden && group.activeEditor === input) {
				return group;
			}
		}
		return undefined;
	}

	private checkVisibleCodexStartupErrors(): void {
		for (const group of this.groups.groups) {
			const pageHidden = Boolean((group as { readonly pageHidden?: boolean }).pageHidden);
			if (pageHidden) {
				continue;
			}
			const active = group.activeEditor;
			if (active instanceof WebviewInput && active.viewType === CODEX_EDITOR_VIEW_TYPE) {
				this.maybeRecoverCodexStartupError(active);
			}
		}
	}

	private maybeRecoverCodexStartupError(input: WebviewInput): void {
		if (this._store.isDisposed || input.isDisposed() || input.viewType !== CODEX_EDITOR_VIEW_TYPE) {
			return;
		}
		if (!isCodexStartupErrorHtml(input.webview.currentHtml)) {
			return;
		}
		const group = this.findVisibleActiveGroup(input);
		if (!group || this.inFlightRecoveries.has(input)) {
			return;
		}

		const boundSession = input.agentSessionResource;
		const targetUri = boundSession?.scheme === 'aexus-codex' && boundSession.path.length > 1
			? URI.from({ scheme: 'openai-codex', authority: 'route', path: '/local' + boundSession.path })
			: input.resource;
		if (!targetUri) {
			return;
		}

		const recoveryKey = boundSession?.toString() ?? targetUri.toString();
		const now = Date.now();
		if (this.recoveryHistory.size > 128) {
			for (const [k, list] of this.recoveryHistory) {
				if (!list.length || now - list[list.length - 1] >= CODEX_RECOVERY_WINDOW_MS) {
					this.recoveryHistory.delete(k);
				}
			}
		}
		const recent = (this.recoveryHistory.get(recoveryKey) ?? []).filter(ts => now - ts < CODEX_RECOVERY_WINDOW_MS);
		if (recent.length >= CODEX_RECOVERY_MAX_PER_WINDOW) {
			this.recoveryHistory.set(recoveryKey, recent);
			return;
		}
		if (recent.length > 0 && now - recent[recent.length - 1] < CODEX_RECOVERY_COOLDOWN_MS) {
			this.recoveryHistory.set(recoveryKey, recent);
			return;
		}
		recent.push(now);
		this.recoveryHistory.set(recoveryKey, recent);

		this.inFlightRecoveries.add(input);
		void this.recoverPoisonedCodexTab(group, input, targetUri, boundSession);
	}

	private async recoverPoisonedCodexTab(
		group: IEditorGroup,
		input: WebviewInput,
		targetUri: URI,
		boundSession: URI | undefined,
	): Promise<void> {
		try {
			if (this._store.isDisposed || input.isDisposed()) {
				return;
			}
			const index = group.getIndexOfEditor(input);
			if (index < 0) {
				return;
			}
			const pinned = group.isPinned(input);
			const sticky = group.isSticky(input);
			const closed = await group.closeEditor(input, { preserveFocus: false });
			if (!closed || this._store.isDisposed) {
				return;
			}
			const pane = await this.editors.openEditor({
				resource: targetUri,
				options: {
					index,
					pinned,
					sticky,
					override: CODEX_EDITOR_VIEW_TYPE,
				},
			}, group);
			if (pane?.input instanceof WebviewInput && boundSession && !pane.input.agentSessionResource) {
				this.bindInput(pane.input, boundSession);
			}
		} catch {
			// Best-effort self-healing; never throw unhandled rejections on recovery failure.
		} finally {
			this.inFlightRecoveries.delete(input);
		}
	}

	private attachCodex(input: WebviewInput, store: DisposableStore): void {
		const pendingRequests = new Map<string, number>();
		ensureCodexWebviewReadinessTracked(input, input.webview);
		store.add(toDisposable(() => clearCodexWebviewNavigation(input.webview)));

		if (input.webview.onDidChangeHtml) {
			store.add(input.webview.onDidChangeHtml(html => {
				if (isCodexStartupErrorHtml(html)) {
					this.maybeRecoverCodexStartupError(input);
				}
			}));
		}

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

		const recordPendingRequest = (rawId: unknown) => {
			if (typeof rawId === 'string' || typeof rawId === 'number') {
				const now = Date.now();
				prunePending(now);
				pendingRequests.set(String(rawId), now);
			}
		};

		const handleMcpResponseBody = (body: Record<string, unknown>) => {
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
			const threadId = thread?.id ?? result?.threadId ?? result?.conversationId;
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
		};

		store.add(input.webview.onMessage(({ message }) => {
			const msg = asRecord(message);
			if (!msg || typeof msg.type !== 'string') {
				return;
			}
			if (msg.type === 'thread-prewarm-start') {
				const req = asRecord(msg.request) ?? msg;
				recordPendingRequest(req.id);
				const params = asRecord(req.params);
				const threadId = params?.threadId ?? params?.conversationId;
				if (isUuid(threadId)) {
					this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + threadId.trim() }));
				}
				return;
			}
			if (CODEX_DIRECT_CONVERSATION_MESSAGE_TYPES.has(msg.type)) {
				const cid = msg.conversationId ?? msg.threadId;
				if (isUuid(cid)) {
					this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + cid.trim() }));
				}
				return;
			}
			if (msg.type === 'navigate-in-new-editor-tab') {
				// Never bind the source tab to the destination route here: when
				// replaceCurrentEditor is true, the Codex extension executes
				// `await vscode.open(newUri); sourcePanel.dispose();`. Binding the
				// dying source tab beforehand makes editorCommands.ts deduplicate
				// vscode.open against it and then dispose the tab immediately.
				return;
			}
			if (msg.type === 'vscode-capn-rpc-message') {
				const rawCapn = msg.message ?? msg;
				const call = extractCodexCapnRpcCall(rawCapn);
				if (!call) {
					const presentedId = extractCodexPresentedConversationId(rawCapn);
					if (presentedId) {
						this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + presentedId }));
					}
					return;
				}
				if (call.method === 'setConversationPresented') {
					const presentedId = extractCodexPresentedConversationId(rawCapn);
					if (presentedId) {
						this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + presentedId }));
					}
					return;
				}
				if (call.method === 'retainActiveConversation') {
					const cid = extractCapnConversationIdArg(call.args[0]);
					if (cid) {
						this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + cid }));
					}
					return;
				}
				if (call.method === 'resumeConversation') {
					const arg0 = asRecord(call.args[0]);
					const intent = typeof arg0?.intent === 'string' ? arg0.intent : undefined;
					const cid = extractCapnConversationIdArg(call.args[0]);
					if (cid && (intent === undefined || intent === 'open' || intent === 'view')) {
						this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + cid }));
					}
					return;
				}
				if (CODEX_CAPN_TURN_BIND_METHODS.has(call.method)) {
					const cid = extractCapnConversationIdArg(call.args[0]);
					const targetRes = cid
						? URI.from({ scheme: 'aexus-codex', path: '/' + cid })
						: input.agentSessionResource;
					if (cid) {
						this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + cid }));
					}
					if (CODEX_CAPN_STREAM_START_METHODS.has(call.method)) {
						this.setStreaming(input, targetRes, true);
					} else if (CODEX_CAPN_STREAM_END_METHODS.has(call.method)) {
						this.setStreaming(input, targetRes, false);
					}
					return;
				}
				if (CODEX_CAPN_STREAM_START_METHODS.has(call.method)) {
					const cid = extractCapnConversationIdArg(call.args[0]);
					const targetRes = cid
						? URI.from({ scheme: 'aexus-codex', path: '/' + cid })
						: input.agentSessionResource;
					this.setStreaming(input, targetRes, true);
					return;
				}
				if (CODEX_CAPN_TITLE_SET_METHODS.has(call.method)) {
					const cid = extractCapnConversationIdArg(call.args[0]);
					const rawTitle = typeof call.args[1] === 'string' ? call.args[1].trim() : '';
					const opts = asRecord(call.args[2]);
					const isManual = opts?.source === 'manual';
					if (cid && rawTitle && (isManual || !isGenericSessionTitle(rawTitle))) {
						this.sessions.applyExternalTitleUpdate?.(
							URI.from({ scheme: 'aexus-codex', path: '/' + cid }),
							rawTitle,
							isManual,
						);
					}
					return;
				}
				return;
			}
			if (msg.type !== 'mcp-request') {
				return;
			}
			const req = asRecord(msg.request) ?? msg;
			const method = typeof req.method === 'string' ? req.method : undefined;
			const params = asRecord(req.params);
			if (!method) {
				return;
			}
			if (CODEX_BIND_REQUEST_METHODS.has(method)) {
				recordPendingRequest(req.id);
			}
			const targetThreadId = params?.threadId ?? params?.conversationId;
			if (isCodexSingleThreadMethod(method) && isUuid(targetThreadId)) {
				this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + targetThreadId.trim() }));
			}
			if (CODEX_STREAM_START_METHODS.has(method)) {
				const targetRes = isUuid(targetThreadId)
					? URI.from({ scheme: 'aexus-codex', path: '/' + targetThreadId.trim() })
					: input.agentSessionResource;
				this.setStreaming(input, targetRes, true);
			}
			if (method === 'thread/name/set' && isUuid(targetThreadId)) {
				const rawName = typeof params?.name === 'string' ? params.name : (typeof params?.threadName === 'string' ? params.threadName : undefined);
				const trimmed = rawName?.trim();
				if (trimmed) {
					this.sessions.applyExternalTitleUpdate?.(
						URI.from({ scheme: 'aexus-codex', path: '/' + targetThreadId.trim() }),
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
			if (msg.type === 'vscode-capn-rpc-message') {
				const createdId = extractCodexCapnRpcCreatedConversationId(msg.message);
				if (createdId) {
					this.bindInput(input, URI.from({ scheme: 'aexus-codex', path: '/' + createdId }));
				}
				return;
			}
			if (msg.type === 'mcp-response') {
				handleMcpResponseBody(asRecord(msg.message) ?? asRecord(msg.response) ?? msg);
				return;
			}
			if ((msg.marker === 'codex-host-chunked-message-v1' || msg.type === 'codex-host-chunked-message-v1') && pendingRequests.size > 0) {
				const applyChunkHint = (hint: { readonly id: string; readonly threadId: string; readonly title?: string } | undefined) => {
					if (!hint) {
						return;
					}
					const sentAt = pendingRequests.get(hint.id);
					if (sentAt === undefined) {
						return;
					}
					pendingRequests.delete(hint.id);
					if (Date.now() - sentAt <= PENDING_REQUEST_TTL_MS) {
						const resource = URI.from({ scheme: 'aexus-codex', path: '/' + hint.threadId });
						if (hint.title && !isGenericSessionTitle(hint.title)) {
							this.sessions.applyExternalTitleUpdate?.(resource, hint.title, false);
						}
						this.bindInput(input, resource);
					}
				};
				const rawInner = asRecord(msg.message);
				if (rawInner && rawInner.type === 'mcp-response') {
					handleMcpResponseBody(asRecord(rawInner.message) ?? asRecord(rawInner.response) ?? rawInner);
					return;
				}
				// Real Codex host chunked envelope: { marker: 'codex-host-chunked-message-v1', kind: 'chunk', transferId, sequence: 1, tokens }
				if (msg.kind === 'chunk' && msg.sequence === 1 && Array.isArray(msg.tokens)) {
					applyChunkHint(extractChunkedTokensMcpResponseHint(msg.tokens, pendingRequests));
					return;
				}
				const chunkIndex = typeof msg.chunkIndex === 'number' ? msg.chunkIndex : typeof msg.index === 'number' ? msg.index : 0;
				const chunkText = typeof msg.chunk === 'string'
					? msg.chunk
					: typeof msg.data === 'string'
						? msg.data
						: typeof msg.payload === 'string'
							? msg.payload
							: typeof msg.text === 'string'
								? msg.text
								: undefined;
				if (chunkIndex === 0 && chunkText) {
					applyChunkHint(extractChunkedMcpResponseHint(chunkText, pendingRequests));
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
				const changedSession = Boolean(input.agentSessionResource && !isEqual(input.agentSessionResource, targetResource));
				// Allow initial bind, or rebind when Claude switches/forks in-place to a different valid session ID
				// (or when confirmed/selected from list, or if previous bind was unconfirmed).
				if (!input.agentSessionResource || changedSession || idConfirmed || idFromList || !confirmed) {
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
