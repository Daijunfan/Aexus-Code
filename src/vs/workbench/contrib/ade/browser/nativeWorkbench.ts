/* Copy alongside nativeSessionAdapter.ts into workbench/contrib/ade/browser.
 * Construct once in a workbench contribution with IInstantiationService.createInstance.
 * This file runs in the browser layer. Authenticated transport belongs in Electron main.
 */
import { DeferredPromise } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter } from '../../../../base/common/event.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { observableValue, transaction } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { ChatViewPaneTarget, IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatRequestQueueKind, ElicitationState, IChatProgress, IChatService } from '../../chat/common/chatService/chatService.js';
import { IChatSession, IChatSessionHistoryItem, IChatSessionProviderOptionGroup, IChatSessionServerRequest, IChatSessionsService } from '../../chat/common/chatSessionsService.js';
import { ChatAgentLocation, ChatModeKind } from '../../chat/common/constants.js';
import { ChatElicitationRequestPart } from '../../chat/common/model/chatProgressTypes/chatElicitationRequestPart.js';
import { ChatToolInvocation } from '../../chat/common/model/chatProgressTypes/chatToolInvocation.js';
import { IChatAgentRequest, IChatAgentService } from '../../chat/common/participants/chatAgents.js';
import { ToolDataSource } from '../../chat/common/tools/languageModelToolsService.js';
import { NativeSessionAdapter, NativeSessionTransport, NativeTarget, SessionSelection, SessionStreamEvent } from './nativeSessionAdapter.js';

const scheme = 'aether-session';
export interface NativeWorkbenchScope {
	restore?(projectId: string, unitId: string): Promise<NativeTarget>;
	openSidebar?(target: NativeTarget, resource: URI): Promise<void>;
	file(target: NativeTarget, path: string): { uri: URI; beforeContentUri?: URI; afterContentUri?: URI };
	options(target: NativeTarget): Promise<{ models: readonly string[]; efforts: readonly string[] }>;
	configure?(target: NativeTarget, selection: SessionSelection, signal: AbortSignal): Promise<void>;
	resolveApproval(target: NativeTarget, requestId: string, approved: boolean, signal: AbortSignal, turnId: string): Promise<void>;
}
type Start = Extract<SessionStreamEvent, { type: 'turn.started' }>;
type Finish = Extract<SessionStreamEvent, { type: 'turn.finished' }>;
type Tool = { card: ChatToolInvocation; input: string; output: string[] };
interface Turn {
	start: Start;
	prompt: string;
	parts: IChatProgress[];
	tools: Map<string, Tool>;
	approvalIds: Set<string>;
	end?: Finish;
	thinkingRun: number;
	lastType?: string;
}
function makeTurn(start: Start, prompt?: string): Turn {
	return { start, prompt: prompt ?? start.prompt ?? ({human:'Earlier human message (text unavailable)', dispatch:'Dispatched task', steer:'Steering message (text unavailable)'}[start.source]), parts: [], tools: new Map(), approvalIds: new Set(), thinkingRun: 0 };
}
function card(id: string, name: string, input: string, subagent = false) {
	return new ChatToolInvocation({
		invocationMessage: name,
		toolSpecificData: subagent
			? { kind: 'subagent', description: name, agentDisplayName: name, isActive: true, hasStarted: true }
			: { kind: 'input', rawInput: input, editable: false }
	}, { id: name, displayName: name, modelDescription: name, source: ToolDataSource.External }, id, undefined, input);
}
function historyOf(turns: Iterable<Turn>): IChatSessionHistoryItem[] {
	const rows: IChatSessionHistoryItem[] = [];
	for (const turn of turns) {
		rows.push({ type: 'request', participant: scheme, id: turn.start.turn_id, prompt: turn.prompt, timestamp: turn.start.ts_ms, isSystemInitiated: turn.start.source === 'dispatch' });
		rows.push({ type: 'response', participant: scheme, parts: [...turn.parts], completedAt: turn.end?.ts_ms,
			isCanceled: turn.end?.status === 'interrupted',
			errorDetails: turn.end?.status === 'error' ? { message: turn.end.error || 'Aether turn failed' } : undefined });
	}
	return rows;
}

class NativeContent extends Disposable implements IChatSession {
	private readonly ended = this._register(new Emitter<void>());
	readonly onWillDispose = this.ended.event;
	private readonly started = this._register(new Emitter<IChatSessionServerRequest>());
	readonly onDidStartServerRequest = this.started.event;
	private readonly changed = this._register(new Emitter<readonly IChatSessionHistoryItem[]>());
	readonly onDidChangeHistory = this.changed.event;
	readonly progressObs = observableValue<IChatProgress[]>(this, []);
	readonly isCompleteObs = observableValue(this, true);
	readonly isInputBlocked = observableValue(this, true);
	readonly preserveHistoryItemIdentity = true;
	private readonly cancellation = new AbortController();
	private readonly turns = new Map<string, Turn>();
	private active: Turn | undefined;
	private local?: { text: string; turnId?: string; beforeAck?: SessionStreamEvent[]; progress: (parts: IChatProgress[]) => void; done: DeferredPromise<void> };
	private readonly adapter: NativeSessionAdapter;
	private initialized = false;
	private disposed = false;
	readonly options = new Map<string, string>();
	get title() { return this.target.title; }
	get history() { return historyOf(this.turns.values()); }

	constructor(readonly sessionResource: URI, private readonly target: NativeTarget, transport: NativeSessionTransport,
		private readonly scope: NativeWorkbenchScope, private readonly chats: IChatService,
		private readonly sessions: IChatSessionsService, private readonly notifications: INotificationService,
		private readonly groupPrefix: string) {
		super();
		this.adapter = new NativeSessionAdapter(target, transport, {
			connected: () => this.isInputBlocked.set(false, undefined), reset: events => this.reset(events), event: event => this.apply(event, false),
			unavailable: error => {
				if (!this.isInputBlocked.get()) { this.notifications.warn(error.message); }
				this.isInputBlocked.set(true, undefined);
			}
		});
		this._register(toDisposable(() => this.adapter.dispose()));
	}
	async init(groups: IChatSessionProviderOptionGroup[]) {
		for (const group of groups) {
			if (group.items.length) { this.options.set(group.id, group.items[0].id); }
		}
		await this.adapter.start();
		this.initialized = true;
	}
	private reset(events: readonly SessionStreamEvent[]) {
		const prompts = new Map(Array.from(this.turns, ([key, turn]) => [key, turn.prompt]));
		this.turns.clear();
		this.active = undefined;
		for (const event of events) {
			this.apply(event, true);
			if (event.type === 'turn.started' && prompts.has(event.turn_id)) { this.turns.get(event.turn_id)!.prompt = prompts.get(event.turn_id)!; }
		}
		transaction(tx => {
			this.isCompleteObs.set(!this.active, tx);
			this.progressObs.set(this.active?.parts.slice() ?? [], tx);
			this.isInputBlocked.set(false, tx);
		});
		if (this.initialized) {
			if (this.local) {
				const turn = this.local.turnId ? this.turns.get(this.local.turnId) : undefined;
				// Replacing a live request's progress through its delta callback would duplicate text.
				// End the local delivery so the authoritative onDidChangeHistory snapshot can replace it.
				void this.local.done.error(new Error(turn?.end?.error || 'Session transcript refreshed after a connection gap'));
				this.local = undefined;
			}
			this.changed.fire(this.history);
		}
	}
	private apply(event: SessionStreamEvent, replay: boolean): void {
		if (!replay) {
			this.isInputBlocked.set(false, undefined);
			if (this.local?.beforeAck) { this.local.beforeAck.push(event); return; }
		}
		if (event.type === 'turn.started') {
			if (this.turns.has(event.turn_id)) { return; }
			const local = !replay && this.local && (this.local.turnId === event.turn_id || (!this.local.turnId && event.source === 'human')) ? this.local : undefined;
			if (local) { local.turnId = event.turn_id; }
			const turn = makeTurn(event, local?.text);
			this.turns.set(event.turn_id, turn);
			this.active = turn;
			if (!replay && !local) {
				this.progressObs.set([], undefined);
				this.started.fire({ id: event.turn_id, prompt: turn.prompt, timestamp: event.ts_ms, isSystemInitiated: event.source === 'dispatch' });
				this.isCompleteObs.set(false, undefined);
			}
			return;
		}
		const turn = this.turns.get(event.turn_id);
		if (!turn || turn.end) { throw new Error('Aether event outside an open turn: ' + event.type); }
		const parts = this.parts(turn, event);
		turn.lastType = event.type;
		turn.parts.push(...parts);
		const local = this.local?.turnId === event.turn_id ? this.local : undefined;
		if (!replay && parts.length) {
			if (local) { local.progress(parts); }
			else if (this.active === turn) { this.progressObs.set(turn.parts.slice(), undefined); }
		}
		if (event.type === 'turn.finished') {
			turn.end = event;
			if (this.active === turn) { this.active = undefined; }
			if (!replay) {
				if (local) {
					if (event.status === 'error') { void local.done.error(new Error(event.error || 'Aether turn failed')); }
					else { void local.done.complete(); }
				} else {
					this.isCompleteObs.set(true, undefined);
					this.changed.fire(this.history);
				}
			}
		}
	}
	private parts(turn: Turn, event: Exclude<SessionStreamEvent, Start>): IChatProgress[] {
		switch (event.type) {
			case 'markdown.delta': return [{ kind: 'markdownContent', content: new MarkdownString(event.text) }];
			case 'thinking.delta':
				if (turn.lastType !== event.type) { turn.thinkingRun++; }
				return [{ kind: 'thinking', id: event.turn_id + '/' + turn.thinkingRun, value: event.text }];
			case 'tool.started': {
				const key = 'tool/' + event.call_id;
				if (turn.tools.has(key)) { throw new Error('Duplicate Aether tool call'); }
				const tool = card(event.call_id, event.name, event.input_preview);
				turn.tools.set(key, { card: tool, input: event.input_preview, output: [] });
				return [tool];
			}
			case 'tool.output': case 'tool.finished': {
				const tool = turn.tools.get('tool/' + event.call_id);
				if (!tool) { throw new Error('Aether tool event lacks tool.started'); }
				if (event.type === 'tool.output') {
					tool.output.push(event.chunk);
					tool.card.acceptProgress({ message: event.chunk });
				} else {
					const failed = event.status === 'error';
					void tool.card.didExecuteTool({ content: [], toolResultError: failed || undefined,
						toolResultMessage: tool.card.toolId + ' · ' + event.status + (event.exit_code == null ? '' : ' (' + event.exit_code + ')'),
						toolResultDetails: { input: tool.input, output: [{ type: 'embed', isText: true, value: tool.output.join('') }], isError: failed } }, true);
				}
				return [];
			}
			case 'file.diff': return [{ kind: 'externalEdit', editKind: 'edit', ...this.scope.file(this.target, event.path), diff: { added: event.added, removed: event.removed } }];
			case 'subagent.activity': {
				const key = 'sub/' + event.sub_id;
				const existing = turn.tools.get(key);
				const tool = existing?.card ?? card(key, event.label, '', true);
				if (!existing) { turn.tools.set(key, { card: tool, input: '', output: [] }); }
				if (event.status !== 'running') {
					void tool.didExecuteTool({ content: [], toolResultMessage: event.label,
						toolSpecificData: { kind: 'subagent', description: event.label, agentDisplayName: event.label, isActive: false, isError: event.status === 'error' },
						toolResultError: event.status === 'error' || undefined }, true);
				}
				return existing ? [] : [tool];
			}
			case 'approval.request': {
				if (turn.approvalIds.has(event.req_id)) { return []; }
				turn.approvalIds.add(event.req_id);
				let busy = false;
				const resolve = async (approved: boolean) => {
					if (busy || this.disposed || turn.end || this.turns.get(event.turn_id) !== turn) { throw new Error('Aether approval is no longer actionable'); }
					busy = true;
					try { await this.scope.resolveApproval(this.target, event.req_id, approved, this.cancellation.signal, event.turn_id); }
					catch (error) { busy = false; throw error; }
					return approved ? ElicitationState.Accepted : ElicitationState.Rejected;
				};
				const part = new ChatElicitationRequestPart(event.title, event.detail, this.title, 'Allow', 'Deny', () => resolve(true), () => resolve(false), ToolDataSource.External);
				return [part];
			}
			case 'usage.updated': return [
				{ kind: 'usage', promptTokens: event.in_tokens, completionTokens: event.out_tokens },
				{ kind: 'progressMessage', id: event.turn_id + '/cost', content: new MarkdownString('USD ' + (event.cost_usd_micros / 1_000_000).toFixed(6)) }
			];
			case 'turn.finished':
				return event.status === 'error' ? [{ kind: 'warning', content: new MarkdownString().appendText(event.error || 'Aether turn failed') }] : [];
		}
	}

	private selection(): SessionSelection {
		const get = (suffix: string) => {
			const value = this.sessions.getSessionOption(this.sessionResource, this.groupPrefix + suffix);
			const id = typeof value === 'string' ? value : value?.id;
			return !id || id === '__aether_profile__' ? undefined : id;
		};
		return { model: get('model'), effort: get('effort') };
	}
	readonly interruptActiveResponseCallback = async () => {
		try { await this.adapter.cancelTurn(); return true; }
		catch (error) { this.notifications.error(error instanceof Error ? error : String(error)); return false; }
	};

	readonly requestHandler = async (request: IChatAgentRequest, progress: (parts: IChatProgress[]) => void, _history: unknown[], token: CancellationToken) => {
		if (token.isCancellationRequested || this.disposed || this.isInputBlocked.get()) { throw new Error('Aether session is unavailable'); }
		if (this.active) { await this.adapter.steer(request.message); return; }
		if (this.local) { throw new Error('Aether is waiting for the previous turn'); }
		const selection = this.selection();
		if (selection.model || selection.effort) {
			if (!this.scope.configure) { throw new Error('This aetherd has no verified unit model/effort update API. Choose Current profile or update the unit in Engineering.'); }
			await this.scope.configure(this.target, selection, this.cancellation.signal);
		}
		if (token.isCancellationRequested || this.disposed) { throw new Error('Aether request cancelled'); }
		const local: NonNullable<NativeContent['local']> = { text: request.message, progress, done: new DeferredPromise<void>(), beforeAck: [] };
		this.local = local;
		const store = new DisposableStore();
		const completion = local.done.p;
		// A final frame can precede the response to the initiating POST.
		void completion.catch(() => {});
		store.add(token.onCancellationRequested(() => {
			void this.interruptActiveResponseCallback().then(stopped => {
				if (stopped) { void local.done.complete(); }
			});
		}));
		// The stock queue picker represents Steer as a pending request on the native model.
		// Claim it synchronously before it can be sent a second time when the active turn ends.
		const model = this.chats.getSession(this.sessionResource);
		if (model) {
			store.add(model.onDidChangePendingRequests(() => {
				const pending = model.getPendingRequests();
				const steering = pending.filter(p => p.kind === ChatRequestQueueKind.Steering);
				if (!steering.length) { return; }
				for (const p of steering) { this.chats.consumePendingRequest(this.sessionResource, p.request.id, request.requestId); }
				this.chats.setPendingRequests(this.sessionResource, pending.filter(p => p.kind !== ChatRequestQueueKind.Steering).map(p => ({ requestId: p.request.id, kind: p.kind })));
				for (const p of steering) {
					const text = p.request.message.text;
					void this.adapter.steer(text).catch(error => this.notifications.error('Steer failed: ' + String(error) + '\n' + text));
				}
			}));
		}
		try {
			local.turnId = await this.adapter.message(request.message, selection);
			const events = local.beforeAck;
			local.beforeAck = undefined;
			for (const event of events ?? []) { this.apply(event, false); }
			await completion;
		} finally {
			if (this.local === local) { this.local = undefined; }
			store.dispose();
			for (const event of local.beforeAck ?? []) { this.apply(event, false); }
		}
	};

	override dispose(): void {
		if (this.disposed) { return; }
		this.disposed = true;
		this.cancellation.abort();
		this.ended.fire();
		if (this.local) { void this.local.done.error(new Error('Aether view closed')); }
		super.dispose();
	}
}

/** Single registration shared by all Engineering panes and native Chat editors in one window. */
export class AetherNativeWorkbench extends Disposable {
	private readonly targets = new Map<string, NativeTarget>();
	private readonly groups = new Map<string, IChatSessionProviderOptionGroup[]>();
	private nextGroup = 0;
	private readonly groupIds = new Map<string, string>();
	constructor(transport: NativeSessionTransport, private readonly scope: NativeWorkbenchScope,
		@IChatSessionsService sessions: IChatSessionsService,
		@IChatAgentService agents: IChatAgentService,
		@IChatWidgetService private readonly widgets: IChatWidgetService,
		@IChatService chats: IChatService,
		@INotificationService notifications: INotificationService) {
		super();
		this._register(sessions.registerChatSessionContribution({type: scheme, name: 'Aether', displayName: 'Aether',
			description: 'Persistent Aether unit conversation', icon: '$(comment-discussion)', hideFromSessionTypePicker: true,
			requiresCopilotSignIn: false, supportsDelegation: false, supportsAutoModel: true}));
		this._register(sessions.registerChatSessionContentProvider(scheme, {
			provideChatSessionContent: async (resource, token) => {
				const key = resource.toString();
				let target = this.targets.get(key);
				if (!target) {
					const [, projectId, unitId, ...more] = resource.path.split('/');
					if (!scope.restore || resource.scheme !== scheme || resource.authority || resource.query || resource.fragment ||
						!projectId || !unitId || more.length || [projectId, unitId].some(id => id === '.' || id === '..' || id.includes('\\'))) {
						throw new Error('Invalid or unresolvable Aether session identity');
					}
					const restored = await scope.restore(projectId, unitId);
					if (restored.projectId !== projectId || restored.unitId !== unitId) { throw new Error('Aether restore scope mismatch'); }
					target = {...restored, wsUrl: ''};
					this.targets.set(key, target);
				}
				let prefix = this.groupIds.get(key);
				if (!prefix) { prefix = 'aether' + ++this.nextGroup + '.'; this.groupIds.set(key, prefix); }
				const content = new NativeContent(resource, target, transport, scope, chats, sessions, notifications, prefix);
				const stop = token.onCancellationRequested(() => content.dispose());
				try {
					const options = await scope.options(target).catch((error: unknown) => {
						notifications.warn('Aether model probe failed: ' + String(error));
						return { models: [], efforts: [] };
					});
					if (token.isCancellationRequested) { throw new Error('Aether view closed'); }
					const groups = [
						{ id: prefix + 'model', name: 'Model', values: options.models },
						{ id: prefix + 'effort', name: 'Reasoning effort', values: options.efforts }
					].filter(g => g.values.length).map(g => ({id:g.id, name:g.name, items:[{id:'__aether_profile__',name:'Current profile',default:true}, ...[...new Set(g.values)].filter(Boolean).map(id => ({ id, name:id }))]}));
					this.groups.set(key, groups);
					sessions.setOptionGroupsForSessionType(scheme, 0, [...this.groups.values()].flat());
					await content.init(groups);
					return content;
				} catch (error) { content.dispose(); throw error; }
				finally { stop.dispose(); }
			}
		}));
		this._register(agents.registerDynamicAgent({ id: scheme, name: 'aether', fullName: 'Aether', description: 'Aether unit',
			extensionId: new ExtensionIdentifier('aexus.aether'), extensionVersion: undefined, extensionPublisherId: 'aexus',
			extensionDisplayName: 'Aether', isDefault: false, isDynamic: true, isCore: true,
			metadata: {themeIcon: Codicon.commentDiscussion}, slashCommands: [], disambiguation: [],
			locations: [ChatAgentLocation.Chat], modes: [ChatModeKind.Agent, ChatModeKind.Ask]
		}, {
			invoke: async (request, progress, history, token) => {
				const content = await sessions.getOrCreateChatSession(request.sessionResource, token);
				if (!content.requestHandler) { throw new Error('Aether content provider unavailable'); }
				await content.requestHandler(request, progress, history, token);
				return {};
			}
		}));
		this._register(toDisposable(() => { sessions.setOptionGroupsForSessionType(scheme, 0); this.targets.clear(); this.groups.clear(); this.groupIds.clear(); }));
	}
	async openNativeSession(target: NativeTarget): Promise<void> {
		if ([target.unitId, target.projectId].some(id => !id || /[\/\\]/.test(id) || id === '.' || id === '..')) { throw new Error('Invalid Aether identity'); }
		const resource = URI.from({scheme, path:'/' + target.projectId + '/' + target.unitId});
		this.targets.set(resource.toString(), {...target, wsUrl: ''});
		if (this.scope.openSidebar) { return this.scope.openSidebar(target, resource); }
		const widget = await this.widgets.openSession(resource, ChatViewPaneTarget, { revealIfOpened: true });
		if (!widget) { throw new Error('Native Chat view could not be opened'); }
	}
}
