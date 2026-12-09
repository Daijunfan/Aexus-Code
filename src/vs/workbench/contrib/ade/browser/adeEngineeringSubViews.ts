/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { IAdeControlCenterService } from '../../../../platform/ade/common/adeControlCenterIpc.js';
import {
	formatLevelLabel,
	IAdeAgentNode,
	IAdeProjectSnapshot,
	IAdeTicketSummaryCard,
	IAdeUiTicketFullInspection,
	IAdeWhiteboard,
} from '../../../../platform/ade/common/adeModels.js';
import { adeBi } from '../common/adeLocalization.js';
import { IAdeAgentContextUsage } from './adeContextUsageTracker.js';

export type AdeEngineeringSubViewId = 'map' | 'secretary' | 'board';

export interface IAdeEngineeringSubViewRenderState {
	readonly projectName: string;
	readonly snapshot: IAdeProjectSnapshot | undefined;
	readonly liveChatStateByAgentId: ReadonlyMap<string, 'idle' | 'working' | 'pending'>;
	readonly contextUsageByAgentId: ReadonlyMap<string, IAdeAgentContextUsage>;
}

export interface IAdeSecretarySubViewCallbacks {
	readonly onOpenAgentChat: (agentId: string, side: boolean) => void;
	readonly onSendInlinePrompt: (agentId: string, prompt: string) => void;
	readonly onCancelInlinePrompt: (agentId: string) => void;
	readonly onCreateAgent: (anchorEl: HTMLElement) => void;
	readonly onFocusAgentOnMap: (agentId: string) => void;
	readonly onSwitchToSubView: (view: AdeEngineeringSubViewId) => void;
	readonly onInspectTicketOnBoard: (ticketId: string) => void;
	readonly onInputFocusChange: (focused: boolean) => void;
}

export interface IAdeBoardSubViewCallbacks {
	readonly onCreateWhiteboard: (anchorEl: HTMLElement) => void;
	readonly onOpenWhiteboard: (wb: IAdeWhiteboard, anchorEl: HTMLElement) => void;
	readonly onRefreshProject: () => void;
	readonly onInputFocusChange: (focused: boolean) => void;
}

function formatRelativeTs(ts: number): string {
	if (!ts || !Number.isFinite(ts)) {
		return '';
	}
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) {
		return `${diffSec}s`;
	}
	const min = Math.floor(diffSec / 60);
	if (min < 60) {
		return `${min}m`;
	}
	const hr = Math.floor(min / 60);
	if (hr < 24) {
		return `${hr}h`;
	}
	return `${Math.floor(hr / 24)}d`;
}

function resolveAgentNameMap(snapshot: IAdeProjectSnapshot): Map<string, string> {
	const map = new Map<string, string>();
	for (const a of snapshot.agents) {
		map.set(a.agent_id, a.name);
	}
	for (const d of snapshot.deleted_agents) {
		if (!map.has(d.agent_id)) {
			map.set(d.agent_id, d.name);
		}
	}
	return map;
}

function bindCardActivate(el: HTMLElement, store: DisposableStore, onActivate: () => void): void {
	el.setAttribute('role', 'button');
	el.tabIndex = 0;
	store.add(addDisposableListener(el, EventType.CLICK, () => onActivate()));
	store.add(addDisposableListener(el, EventType.KEY_DOWN, (e: KeyboardEvent) => {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			onActivate();
		}
	}));
}

/**
 * Secretary Sub-View inside ADE Engineering Editor:
 * Executive command hub for the project's Lead/Secretary & team roster,
 * with a persistent direct-dispatch composer that never loses focus or IME state
 * while live agent statuses, context meters, and ticket pulse update around it.
 */
export class AdeEngineeringSecretarySubView extends Disposable {
	private readonly dynamicDisposables = this._register(new DisposableStore());
	private readonly heroEl: HTMLElement;
	private readonly metricsEl: HTMLElement;
	private readonly targetSelect: HTMLSelectElement;
	private readonly sendBtn: HTMLButtonElement;
	private readonly textarea: HTMLTextAreaElement;
	private readonly rosterCountEl: HTMLElement;
	private readonly rosterBodyEl: HTMLElement;
	private readonly pulseBodyEl: HTMLElement;

	private activeProjectId: string | undefined;
	private selectedTargetAgentId: string | undefined;
	private lastOptionsSig: string | undefined = undefined;
	private lastDynamicSig: string | undefined = undefined;
	private draftText = '';

	constructor(
		container: HTMLElement,
		private readonly callbacks: IAdeSecretarySubViewCallbacks,
	) {
		super();
		clearNode(container);
		const wrap = append(container, $('.ade-sv-container'));

		// 1. Hero Header (dynamic region)
		this.heroEl = append(wrap, $('.ade-sv-hero'));

		// 2. Metrics Strip (dynamic region)
		this.metricsEl = append(wrap, $('.ade-sv-metrics'));

		// 3. Main 2-Column Grid
		const grid = append(wrap, $('.ade-sec-grid'));

		// Left Column: Persistent Direct Dispatch Composer + Dynamic Team Roster
		const leftCol = append(grid, $('div', { style: 'display:flex;flex-direction:column;gap:16px;min-width:0;' }));

		const dispatchSec = append(leftCol, $('.ade-sv-section'));
		const dispatchHead = append(dispatchSec, $('.ade-sv-section-head'));
		const dispatchTitle = append(dispatchHead, $('.ade-sv-section-title'));
		append(dispatchTitle, $('span.codicon.codicon-send'));
		append(dispatchTitle, $('span', {}, adeBi(localize('adeSecDispatchTitle', "Direct Dispatch"), '快速派发指令')));

		const composer = append(dispatchSec, $('.ade-sec-composer'));
		const composerRow = append(composer, $('.ade-sec-composer-row'));
		this.targetSelect = append(composerRow, $('select.ade-sec-select', {
			'aria-label': localize('adeSecTargetAgentAria', "Target agent"),
		})) as HTMLSelectElement;

		this.sendBtn = append(composerRow, $('button.ade-sv-btn.is-primary', { type: 'button' })) as HTMLButtonElement;
		append(this.sendBtn, $('span.codicon.codicon-send'));
		append(this.sendBtn, $('span', {}, adeBi(localize('adeSecSendBtn', "Send Instruction"), '发送指令')));

		this.textarea = append(composer, $('textarea.ade-sec-textarea', {
			'aria-label': localize('adeSecInputAria', "Instruction for selected agent"),
			placeholder: adeBi(localize('adeSecInputDisabledPh', "Create an L1 Lead agent first to start dispatching instructions."), '请先创建 L1 负责人后再派发指令。'),
		})) as HTMLTextAreaElement;

		const doSend = () => {
			const text = this.textarea.value.trim();
			const targetId = this.selectedTargetAgentId ?? this.targetSelect.value;
			if (!text || !targetId) {
				return;
			}
			this.draftText = '';
			this.textarea.value = '';
			this.callbacks.onSendInlinePrompt(targetId, text);
		};

		this._register(addDisposableListener(this.targetSelect, EventType.CHANGE, () => {
			this.selectedTargetAgentId = this.targetSelect.value || undefined;
		}));
		this._register(addDisposableListener(this.textarea, EventType.FOCUS, () => this.callbacks.onInputFocusChange(true)));
		this._register(addDisposableListener(this.textarea, EventType.BLUR, () => this.callbacks.onInputFocusChange(false)));
		this._register(addDisposableListener(this.textarea, EventType.INPUT, () => {
			this.draftText = this.textarea.value;
		}));
		this._register(addDisposableListener(this.textarea, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
				e.preventDefault();
				doSend();
			}
		}));
		this._register(addDisposableListener(this.sendBtn, EventType.CLICK, () => doSend()));

		// Team Roster shell
		const rosterSec = append(leftCol, $('.ade-sv-section'));
		const rosterHead = append(rosterSec, $('.ade-sv-section-head'));
		const rosterTitle = append(rosterHead, $('.ade-sv-section-title'));
		append(rosterTitle, $('span.codicon.codicon-organization'));
		append(rosterTitle, $('span', {}, adeBi(localize('adeSecRosterTitle', "Team Roster"), '团队成员实时状态')));
		this.rosterCountEl = append(rosterHead, $('.ade-sv-badge', {}, '0'));
		this.rosterBodyEl = append(rosterSec, $('div'));

		// Right Column: Recent Ticket Pulse
		const rightCol = append(grid, $('div', { style: 'display:flex;flex-direction:column;gap:16px;min-width:0;' }));
		const pulseSec = append(rightCol, $('.ade-sv-section'));
		const pulseHead = append(pulseSec, $('.ade-sv-section-head'));
		const pulseTitle = append(pulseHead, $('.ade-sv-section-title'));
		append(pulseTitle, $('span.codicon.codicon-pulse'));
		append(pulseTitle, $('span', {}, adeBi(localize('adeSecPulseTitle', "Recent Ticket Pulse"), '近期工单动态')));

		const openBoardLink = append(pulseHead, $('button.ade-sv-mini-btn', { type: 'button' }, adeBi(localize('adeSecViewBoard', "Open Board"), '前往看板'))) as HTMLButtonElement;
		this._register(addDisposableListener(openBoardLink, EventType.CLICK, () => {
			this.callbacks.onSwitchToSubView('board');
		}));
		this.pulseBodyEl = append(pulseSec, $('div', { style: 'display:flex;flex-direction:column;gap:8px;' }));
	}

	resetForProject(projectId: string | undefined): void {
		if (this.activeProjectId === projectId) {
			return;
		}
		this.activeProjectId = projectId;
		this.selectedTargetAgentId = undefined;
		this.draftText = '';
		this.lastOptionsSig = undefined;
		this.lastDynamicSig = undefined;
		this.callbacks.onInputFocusChange(false);
		this.textarea.value = '';
		this.textarea.disabled = true;
		this.sendBtn.disabled = true;
		this.targetSelect.disabled = true;
		clearNode(this.targetSelect);
		this.dynamicDisposables.clear();
		clearNode(this.heroEl);
		clearNode(this.metricsEl);
		clearNode(this.rosterBodyEl);
		clearNode(this.pulseBodyEl);
		this.rosterCountEl.textContent = '0';
	}

	render(state: IAdeEngineeringSubViewRenderState): void {
		const nextProjectId = state.snapshot?.meta.project_id;
		if (nextProjectId && this.activeProjectId && nextProjectId !== this.activeProjectId) {
			this.resetForProject(nextProjectId);
		} else if (nextProjectId) {
			this.activeProjectId = nextProjectId;
		}

		const snap = state.snapshot;
		const agents = snap ? [...snap.agents].sort((a, b) => a.level - b.level || a.name.localeCompare(b.name)) : [];
		const leadAgent: IAdeAgentNode | undefined = agents.find(a => a.is_top_role) ?? agents[0];

		if (
			!this.selectedTargetAgentId
			|| !agents.some(a => a.agent_id === this.selectedTargetAgentId)
		) {
			this.selectedTargetAgentId = leadAgent?.agent_id;
		}

		const workingCount = agents.filter(a => state.liveChatStateByAgentId.get(a.agent_id) === 'working').length;
		const activeTickets = (snap?.tickets ?? []).filter(t => t.status === 'active');

		// 3. Patch Persistent Composer controls without tearing down <textarea> or <select>
		const optionsSig = agents.map(ag => `${ag.agent_id}:${ag.level}:${ag.name}:${ag.engine}`).join('|');
		if (optionsSig !== this.lastOptionsSig) {
			this.lastOptionsSig = optionsSig;
			clearNode(this.targetSelect);
			if (agents.length === 0) {
				append(this.targetSelect, $('option', { value: '' }, adeBi(localize('adeSecNoAgentsOpt', "No agents available"), '暂无可用成员')));
				this.targetSelect.disabled = true;
			} else {
				this.targetSelect.disabled = false;
				for (const ag of agents) {
					const opt = append(this.targetSelect, $('option', { value: ag.agent_id }, `${formatLevelLabel(ag.level)} · ${ag.name} (${ag.engine})`)) as HTMLOptionElement;
					if (ag.agent_id === this.selectedTargetAgentId) {
						opt.selected = true;
					}
				}
			}
		} else if (this.selectedTargetAgentId && this.targetSelect.value !== this.selectedTargetAgentId) {
			this.targetSelect.value = this.selectedTargetAgentId;
		}
		this.sendBtn.disabled = agents.length === 0;
		this.textarea.disabled = agents.length === 0;
		this.textarea.placeholder = agents.length > 0
			? adeBi(localize('adeSecInputPh', "Type a briefing or task instruction... (Enter to send, Shift+Enter for newline)"), '输入需求简报或派发指令…（Enter 发送，Shift+Enter 换行）')
			: adeBi(localize('adeSecInputDisabledPh', "Create an L1 Lead agent first to start dispatching instructions."), '请先创建 L1 负责人后再派发指令。');
		if (this.textarea.value !== this.draftText && this.textarea !== this.textarea.ownerDocument.activeElement) {
			this.textarea.value = this.draftText;
		}

		const recentTickets = [...(snap?.tickets ?? [])]
			.sort((a, b) => b.updated_at - a.updated_at)
			.slice(0, 8);

		// Compute structural signature for Hero/Metrics/Roster/Pulse so 180ms live ticks do not detach buttons mid-click when nothing changed
		const dynamicSig = JSON.stringify([
			state.projectName,
			leadAgent?.agent_id ?? '',
			leadAgent?.name ?? '',
			leadAgent?.role_summary ?? '',
			snap?.whiteboards.length ?? 0,
			activeTickets.length,
			agents.map(ag => {
				const usage = state.contextUsageByAgentId.get(ag.agent_id);
				return [
					ag.agent_id,
					ag.name,
					ag.level,
					ag.engine,
					ag.model ?? '',
					ag.host,
					ag.role_summary ?? '',
					state.liveChatStateByAgentId.get(ag.agent_id) ?? 'idle',
					Math.round(usage?.percent ?? -1),
					usage?.severity ?? '',
					usage?.livePreview?.previewText ?? '',
				];
			}),
			recentTickets.map(tk => [tk.ticket_id, tk.status, tk.updated_at, tk.current_task_title, tk.current_task_summary ?? '', tk.from_id, tk.to_id]),
		]);
		if (dynamicSig === this.lastDynamicSig) {
			return;
		}
		this.lastDynamicSig = dynamicSig;

		this.dynamicDisposables.clear();

		// 1. Patch Hero Header
		clearNode(this.heroEl);
		const heroMain = append(this.heroEl, $('.ade-sv-hero-main'));
		const heroIco = append(heroMain, $('.ade-sv-hero-ico'));
		append(heroIco, $('span.codicon.codicon-briefcase'));
		const heroCopy = append(heroMain, $('div'));
		append(heroCopy, $('.ade-sv-hero-title', {}, leadAgent
			? `${state.projectName} · ${leadAgent.name}`
			: `${state.projectName} · ${adeBi(localize('adeSecTitle', "Secretary"), '秘书台')}`));
		append(heroCopy, $('.ade-sv-hero-sub', {}, leadAgent
			? (leadAgent.role_summary || adeBi(localize('adeSecLeadSub', "Project lead coordinator & direct dispatch hub"), '项目统筹协调与任务直派中心'))
			: adeBi(localize('adeSecEmptySub', "Create an L1 Lead agent to coordinate tasks across this project."), '请先创建顶层 L1 负责人来统筹协调本项目。')));

		const heroActions = append(this.heroEl, $('.ade-sv-hero-actions'));
		if (leadAgent) {
			const openLeadBtn = append(heroActions, $('button.ade-sv-btn.is-primary', { type: 'button' })) as HTMLButtonElement;
			append(openLeadBtn, $('span.codicon.codicon-comment-discussion'));
			append(openLeadBtn, $('span', {}, adeBi(localize('adeSecOpenLeadChat', "Open Lead Chat"), '打开负责人会话')));
			this.dynamicDisposables.add(addDisposableListener(openLeadBtn, EventType.CLICK, () => {
				this.callbacks.onOpenAgentChat(leadAgent.agent_id, false);
			}));
		}
		const addBtn = append(heroActions, $('button.ade-sv-btn', { type: 'button' })) as HTMLButtonElement;
		append(addBtn, $('span.codicon.codicon-add'));
		append(addBtn, $('span', {}, leadAgent
			? adeBi(localize('adeSecAddAgent', "Add Agent"), '招募下属')
			: adeBi(localize('adeSecCreateLead', "Create L1 Lead"), '创建 L1 负责人')));
		this.dynamicDisposables.add(addDisposableListener(addBtn, EventType.CLICK, () => {
			this.callbacks.onCreateAgent(addBtn);
		}));

		// 2. Patch Metrics Row
		clearNode(this.metricsEl);
		const addMetric = (label: string, val: string, accent = false) => {
			const card = append(this.metricsEl, $('.ade-sv-metric-card'));
			append(card, $('.ade-sv-metric-label', {}, label));
			append(card, $(accent ? '.ade-sv-metric-val.is-accent' : '.ade-sv-metric-val', {}, val));
		};
		addMetric(adeBi(localize('adeSecMetricAgents', "Team Agents"), '团队成员'), String(agents.length));
		addMetric(adeBi(localize('adeSecMetricWorking', "Working Now"), '运行中'), String(workingCount), workingCount > 0);
		addMetric(adeBi(localize('adeSecMetricTickets', "Active Tickets"), '活跃工单'), String(activeTickets.length), activeTickets.length > 0);
		addMetric(adeBi(localize('adeSecMetricBoards', "Whiteboards"), '共享白板'), String(snap?.whiteboards.length ?? 0));

		// 4. Patch Live Team Roster
		this.rosterCountEl.textContent = String(agents.length);
		clearNode(this.rosterBodyEl);
		if (agents.length === 0) {
			append(this.rosterBodyEl, $('.ade-sv-empty', {}, adeBi(localize('adeSecNoAgentsMsg', "No agents in this project yet."), '当前项目暂无成员，点击上方“创建 L1 负责人”开始组建团队。')));
		} else {
			const list = append(this.rosterBodyEl, $('.ade-sec-agent-list'));
			for (const ag of agents) {
				const liveState = state.liveChatStateByAgentId.get(ag.agent_id) ?? 'idle';
				const usage = state.contextUsageByAgentId.get(ag.agent_id);
				const card = append(list, $('.ade-sec-agent-card'));

				const top = append(card, $('.ade-sec-agent-top'));
				const ident = append(top, $('.ade-sec-agent-ident'));
				append(ident, $('.ade-sec-lvl-pill', {}, formatLevelLabel(ag.level)));
				append(ident, $('.ade-sec-agent-name', {}, ag.name));

				const statusCls = liveState === 'working' ? 'is-working' : liveState === 'pending' ? 'is-pending' : 'is-ready';
				const statusText = liveState === 'working'
					? adeBi(localize('adeSecWorking', "Working"), '运行中')
					: liveState === 'pending'
						? adeBi(localize('adeSecWaiting', "Waiting"), '等待输入')
						: adeBi(localize('adeSecReady', "Ready"), '就绪');
				append(top, $(`.ade-sec-status-pill.${statusCls}`, {}, statusText));

				const metaParts = [ag.engine, ag.model || 'default', ag.host === 'local' ? 'Local' : ag.host];
				if (ag.role_summary) {
					metaParts.push(ag.role_summary);
				}
				append(card, $('.ade-sec-agent-meta', {}, metaParts.join(' · ')));

				if (usage?.livePreview?.previewText) {
					append(card, $('.ade-sec-agent-preview', {}, usage.livePreview.previewText));
				}

				const foot = append(card, $('.ade-sec-agent-foot'));
				const ctxWrap = append(foot, $('.ade-sec-ctx-wrap'));
				const pct = usage ? Math.round(usage.percent) : 0;
				const track = append(ctxWrap, $('.ade-sec-ctx-track'));
				const fillCls = usage?.severity === 'critical' ? 'is-critical' : usage?.severity === 'warn' ? 'is-warn' : '';
				const fill = append(track, $(fillCls ? `.ade-sec-ctx-fill.${fillCls}` : '.ade-sec-ctx-fill'));
				fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
				append(ctxWrap, $('span', {}, `CTX ${pct}%`));

				const actions = append(foot, $('.ade-sec-agent-actions'));
				if (liveState === 'working') {
					const cancelBtn = append(actions, $('button.ade-sv-mini-btn', { type: 'button' }, adeBi(localize('adeSecStop', "Stop"), '停止'))) as HTMLButtonElement;
					this.dynamicDisposables.add(addDisposableListener(cancelBtn, EventType.CLICK, () => {
						this.callbacks.onCancelInlinePrompt(ag.agent_id);
					}));
				}
				const chatBtn = append(actions, $('button.ade-sv-mini-btn', { type: 'button' }, adeBi(localize('adeSecChatBtn', "Open Chat"), '打开对话'))) as HTMLButtonElement;
				this.dynamicDisposables.add(addDisposableListener(chatBtn, EventType.CLICK, () => {
					this.callbacks.onOpenAgentChat(ag.agent_id, false);
				}));
				const mapBtn = append(actions, $('button.ade-sv-mini-btn', { type: 'button' }, adeBi(localize('adeSecMapBtn', "Map"), '定位地图'))) as HTMLButtonElement;
				this.dynamicDisposables.add(addDisposableListener(mapBtn, EventType.CLICK, () => {
					this.callbacks.onFocusAgentOnMap(ag.agent_id);
				}));
			}
		}

		// 5. Patch Recent Ticket Pulse
		clearNode(this.pulseBodyEl);
		const nameMap = snap ? resolveAgentNameMap(snap) : new Map<string, string>();

		if (recentTickets.length === 0) {
			append(this.pulseBodyEl, $('.ade-sv-empty', {}, adeBi(localize('adeSecNoTickets', "No ticket handoffs recorded yet."), '暂无工单流转记录。')));
		} else {
			for (const tk of recentTickets) {
				const card = append(this.pulseBodyEl, $('.ade-board-ticket-card'));
				append(card, $('.ade-board-ticket-title', {}, tk.current_task_title || tk.ticket_id));
				if (tk.current_task_summary) {
					append(card, $('.ade-board-ticket-summary', {}, tk.current_task_summary));
				}
				const foot = append(card, $('.ade-board-ticket-foot'));
				const fromName = nameMap.get(tk.from_id) ?? tk.from_id;
				const toName = nameMap.get(tk.to_id) ?? tk.to_id;
				append(foot, $('.ade-board-ticket-route', {}, `${fromName} → ${toName}`));
				append(foot, $('span', {}, formatRelativeTs(tk.updated_at)));
				bindCardActivate(card, this.dynamicDisposables, () => {
					this.callbacks.onInspectTicketOnBoard(tk.ticket_id);
				});
			}
		}
	}
}

/**
 * Board Sub-View inside ADE Engineering Editor:
 * Kanban board of project tickets (Active / Awaiting Return / Frozen / Completed)
 * with a persistent search toolbar (preserving CJK IME & cursor), live Ticket Detail Inspector,
 * and Shared Whiteboards section.
 */
export class AdeEngineeringBoardSubView extends Disposable {
	private readonly contentDisposables = this._register(new DisposableStore());
	private readonly searchInput: HTMLInputElement;
	private readonly addWbBtn: HTMLButtonElement;
	private readonly contentEl: HTMLElement;

	private activeProjectId: string | undefined;
	private searchQuery = '';
	private selectedTicketId: string | undefined;
	private inspectedTicket: IAdeUiTicketFullInspection | undefined;
	private ticketInspectFailed = false;
	private inspectSeq = 0;
	private lastState: IAdeEngineeringSubViewRenderState | undefined;

	constructor(
		container: HTMLElement,
		private readonly controlCenterService: IAdeControlCenterService | undefined,
		private readonly callbacks: IAdeBoardSubViewCallbacks,
	) {
		super();
		clearNode(container);
		const wrap = append(container, $('.ade-sv-container'));

		// 1. Persistent Board Top Toolbar (mounted once so search input never loses focus or IME composition)
		const toolbar = append(wrap, $('.ade-board-toolbar'));
		this.searchInput = append(toolbar, $('input.ade-board-search', {
			type: 'text',
			placeholder: adeBi(localize('adeBoardSearchPh', "Filter tickets & whiteboards..."), '筛选工单与共享白板…'),
			'aria-label': localize('adeBoardSearchAria', "Filter board items"),
		})) as HTMLInputElement;

		this._register(addDisposableListener(this.searchInput, EventType.FOCUS, () => this.callbacks.onInputFocusChange(true)));
		this._register(addDisposableListener(this.searchInput, EventType.BLUR, () => this.callbacks.onInputFocusChange(false)));
		this._register(addDisposableListener(this.searchInput, EventType.INPUT, () => {
			this.searchQuery = this.searchInput.value;
			if (this.lastState) {
				this.renderBoardContent(this.lastState);
			}
		}));

		const actions = append(toolbar, $('.ade-sv-hero-actions'));
		this.addWbBtn = append(actions, $('button.ade-sv-btn.is-primary', { type: 'button' })) as HTMLButtonElement;
		append(this.addWbBtn, $('span.codicon.codicon-add'));
		append(this.addWbBtn, $('span', {}, adeBi(localize('adeBoardAddWb', "New Whiteboard"), '新建白板')));
		this.addWbBtn.disabled = true;
		this._register(addDisposableListener(this.addWbBtn, EventType.CLICK, () => {
			this.callbacks.onCreateWhiteboard(this.addWbBtn);
		}));

		const refreshBtn = append(actions, $('button.ade-sv-btn', { type: 'button' })) as HTMLButtonElement;
		append(refreshBtn, $('span.codicon.codicon-refresh'));
		append(refreshBtn, $('span', {}, adeBi(localize('adeBoardRefresh', "Refresh"), '刷新')));
		this._register(addDisposableListener(refreshBtn, EventType.CLICK, () => {
			this.callbacks.onRefreshProject();
		}));

		// 2. Dynamic Board Content container (columns + detail drawer + whiteboards)
		this.contentEl = append(wrap, $('div', { style: 'display:flex;flex-direction:column;gap:16px;' }));
	}

	resetForProject(projectId: string | undefined): void {
		if (this.activeProjectId === projectId) {
			return;
		}
		this.activeProjectId = projectId;
		this.searchQuery = '';
		this.searchInput.value = '';
		this.callbacks.onInputFocusChange(false);
		this.selectedTicketId = undefined;
		this.inspectedTicket = undefined;
		this.ticketInspectFailed = false;
		this.inspectSeq++;
		this.lastState = undefined;
		this.addWbBtn.disabled = true;
		this.contentDisposables.clear();
		clearNode(this.contentEl);
	}

	selectAndInspectTicket(ticketId: string): void {
		this.selectedTicketId = ticketId;
		this.inspectedTicket = undefined;
		this.ticketInspectFailed = false;
		if (this.lastState) {
			this.renderBoardContent(this.lastState);
			void this.loadTicketInspection(ticketId);
		}
	}

	private async loadTicketInspection(ticketId: string): Promise<void> {
		const projectId = this.lastState?.snapshot?.meta?.project_id;
		if (!projectId || !this.controlCenterService || this._store.isDisposed) {
			return;
		}
		const seq = ++this.inspectSeq;
		try {
			const detail = await this.controlCenterService.inspectTicketFullDetailForUi(projectId, ticketId);
			if (
				this._store.isDisposed
				|| seq !== this.inspectSeq
				|| this.activeProjectId !== projectId
				|| this.selectedTicketId !== ticketId
			) {
				return;
			}
			this.inspectedTicket = detail;
			this.ticketInspectFailed = !detail;
			if (this.lastState && this.lastState.snapshot?.meta.project_id === projectId) {
				this.renderBoardContent(this.lastState);
			}
		} catch {
			if (
				!this._store.isDisposed
				&& seq === this.inspectSeq
				&& this.activeProjectId === projectId
				&& this.selectedTicketId === ticketId
			) {
				this.ticketInspectFailed = true;
				if (this.lastState && this.lastState.snapshot?.meta.project_id === projectId) {
					this.renderBoardContent(this.lastState);
				}
			}
		}
	}

	render(state: IAdeEngineeringSubViewRenderState): void {
		const nextProjectId = state.snapshot?.meta.project_id;
		if (nextProjectId && this.activeProjectId && nextProjectId !== this.activeProjectId) {
			this.resetForProject(nextProjectId);
		} else if (nextProjectId) {
			this.activeProjectId = nextProjectId;
		}
		this.lastState = state;
		this.addWbBtn.disabled = !state.snapshot || state.snapshot.agents.length === 0;
		this.renderBoardContent(state);
	}

	private renderBoardContent(state: IAdeEngineeringSubViewRenderState): void {
		this.contentDisposables.clear();
		clearNode(this.contentEl);

		const snap = state.snapshot;
		const seenTicketIds = new Set<string>();
		const tickets: IAdeTicketSummaryCard[] = [];
		for (const tk of [...(snap?.tickets ?? []), ...(snap?.completed_tickets ?? [])]) {
			if (!seenTicketIds.has(tk.ticket_id)) {
				seenTicketIds.add(tk.ticket_id);
				tickets.push(tk);
			}
		}
		const whiteboards = snap?.whiteboards ?? [];
		const nameMap = snap ? resolveAgentNameMap(snap) : new Map<string, string>();

		const q = this.searchQuery.trim().toLowerCase();
		const filteredTickets = tickets.filter(tk => {
			if (!q) {
				return true;
			}
			const fromName = (nameMap.get(tk.from_id) ?? tk.from_id ?? '').toLowerCase();
			const toName = (nameMap.get(tk.to_id) ?? tk.to_id ?? '').toLowerCase();
			return (
				(tk.ticket_id ?? '').toLowerCase().includes(q)
				|| (tk.current_task_title ?? '').toLowerCase().includes(q)
				|| (tk.current_task_summary ?? '').toLowerCase().includes(q)
				|| (tk.current_task_type ?? '').toLowerCase().includes(q)
				|| fromName.includes(q)
				|| toName.includes(q)
			);
		});

		// 1. Ticket Kanban Columns
		const colSpecs: Array<{
			readonly id: string;
			readonly dotClass: string;
			readonly title: string;
			readonly items: readonly IAdeTicketSummaryCard[];
		}> = [
			{
				id: 'active',
				dotClass: 'is-active',
				title: adeBi(localize('adeBoardColActive', "Active"), '进行中'),
				items: filteredTickets.filter(t => t.status === 'active' && !t.need_return),
			},
			{
				id: 'return',
				dotClass: 'is-return',
				title: adeBi(localize('adeBoardColReturn', "Awaiting Return"), '待回传'),
				items: filteredTickets.filter(t => t.status === 'active' && t.need_return),
			},
			{
				id: 'frozen',
				dotClass: 'is-frozen',
				title: adeBi(localize('adeBoardColFrozen', "Frozen"), '已冻结'),
				items: filteredTickets.filter(t => t.status === 'frozen_orphan'),
			},
			{
				id: 'done',
				dotClass: 'is-done',
				title: adeBi(localize('adeBoardColDone', "Completed"), '已完成'),
				items: filteredTickets.filter(t => t.status === 'destroyed'),
			},
		];

		const colsEl = append(this.contentEl, $('.ade-board-columns'));
		for (const col of colSpecs) {
			const colEl = append(colsEl, $('.ade-board-col', { 'data-ade-board-col': col.id }));
			const head = append(colEl, $('.ade-board-col-head'));
			const titleWrap = append(head, $('.ade-board-col-title'));
			append(titleWrap, $(`.ade-board-col-dot.${col.dotClass}`));
			append(titleWrap, $('span', {}, col.title));
			append(head, $('.ade-sv-badge', {}, String(col.items.length)));

			if (col.items.length === 0) {
				append(colEl, $('.ade-sv-empty', {}, adeBi(localize('adeBoardColEmpty', "No tickets"), '暂无工单')));
			} else {
				const sorted = [...col.items].sort((a, b) => b.updated_at - a.updated_at);
				for (const tk of sorted) {
					const isSel = this.selectedTicketId === tk.ticket_id;
					const card = append(colEl, $(isSel ? '.ade-board-ticket-card.is-selected' : '.ade-board-ticket-card'));
					append(card, $('.ade-board-ticket-title', {}, tk.current_task_title || tk.ticket_id));
					if (tk.current_task_summary) {
						append(card, $('.ade-board-ticket-summary', {}, tk.current_task_summary));
					}
					const foot = append(card, $('.ade-board-ticket-foot'));
					const fromName = nameMap.get(tk.from_id) ?? tk.from_id;
					const toName = nameMap.get(tk.to_id) ?? tk.to_id;
					append(foot, $('.ade-board-ticket-route', {}, `${fromName} → ${toName}`));
					append(foot, $('.ade-board-ticket-type', {}, tk.current_task_type || tk.delivery_mode));
					bindCardActivate(card, this.contentDisposables, () => {
						this.selectAndInspectTicket(tk.ticket_id);
					});
				}
			}
		}

		// 2. Selected Ticket Detail Drawer (inline below columns)
		if (this.selectedTicketId) {
			const selSummary = tickets.find(t => t.ticket_id === this.selectedTicketId);
			if (selSummary) {
				const detail = append(this.contentEl, $('.ade-board-detail'));
				const detailHead = append(detail, $('.ade-sv-section-head'));
				const detailTitle = append(detailHead, $('.ade-sv-section-title'));
				append(detailTitle, $('span.codicon.codicon-issues'));
				append(detailTitle, $('span', {}, `${selSummary.ticket_id} · ${selSummary.current_task_title || selSummary.current_task_type}`));

				const closeBtn = append(detailHead, $('button.ade-sv-mini-btn', { type: 'button' }, adeBi(localize('adeBoardCloseDetail', "Close"), '关闭'))) as HTMLButtonElement;
				this.contentDisposables.add(addDisposableListener(closeBtn, EventType.CLICK, () => {
					this.selectedTicketId = undefined;
					this.inspectedTicket = undefined;
					if (this.lastState) {
						this.renderBoardContent(this.lastState);
					}
				}));

				const tasksWrap = append(detail, $('.ade-board-detail-tasks'));
				if (this.inspectedTicket && this.inspectedTicket.public_ticket.ticket_id === this.selectedTicketId) {
					for (const task of this.inspectedTicket.all_tasks) {
						const item = append(tasksWrap, $('.ade-board-detail-task'));
						append(item, $('div', { style: 'font-weight:600;margin-bottom:3px;' }, `#${task.seq} ${task.from_name} → ${task.to_name} · ${task.task_title || task.task_type}`));
						append(item, $('div', { style: 'opacity:0.85;' }, task.summary || ''));
					}
				} else {
					const item = append(tasksWrap, $('.ade-board-detail-task'));
					append(item, $('div', { style: 'font-weight:600;margin-bottom:3px;' }, selSummary.current_task_title || selSummary.ticket_id));
					append(item, $('div', { style: 'opacity:0.85;' }, selSummary.current_task_summary
						|| (this.ticketInspectFailed
							? adeBi(localize('adeBoardLoadDetailFailed', "Full task history is unavailable for this ticket."), '无法加载该工单的完整任务记录。')
							: adeBi(localize('adeBoardLoadingDetail', "Loading full task chain..."), '正在加载完整任务记录…'))));
				}
			}
		}

		// 3. Project Shared Whiteboards Section
		const wbSec = append(this.contentEl, $('.ade-sv-section'));
		const wbHead = append(wbSec, $('.ade-sv-section-head'));
		const wbTitle = append(wbHead, $('.ade-sv-section-title'));
		append(wbTitle, $('span.codicon.codicon-note'));
		append(wbTitle, $('span', {}, adeBi(localize('adeBoardWhiteboards', "Shared Whiteboards"), '共享白板')));
		append(wbHead, $('.ade-sv-badge', {}, String(whiteboards.length)));

		const filteredWbs = whiteboards.filter(wb => {
			if (!q) {
				return true;
			}
			return wb.name.toLowerCase().includes(q)
				|| wb.storage_host.toLowerCase().includes(q)
				|| wb.tag_categories.some(t => t.toLowerCase().includes(q));
		});

		if (filteredWbs.length === 0) {
			append(wbSec, $('.ade-sv-empty', {}, adeBi(localize('adeBoardNoWb', "No shared whiteboards yet. Click \"New Whiteboard\" to create one."), '暂无共享白板，可点击上方“新建白板”创建。')));
		} else {
			const wbGrid = append(wbSec, $('.ade-board-wb-grid'));
			for (const wb of filteredWbs) {
				const card = append(wbGrid, $('.ade-board-wb-card'));
				const t = append(card, $('.ade-board-wb-title'));
				append(t, $('span.codicon.codicon-note'));
				append(t, $('span', {}, wb.name));
				const ownerName = wb.owner_id ? (nameMap.get(wb.owner_id) ?? wb.owner_id) : adeBi(localize('adeBoardSharedOwner', "Project Shared"), '项目共享');
				append(card, $('.ade-board-wb-meta', {}, `${ownerName} · ${wb.storage_host === 'local' ? 'Local' : wb.storage_host}`));
				if (wb.tag_categories.length > 0) {
					const tags = append(card, $('.ade-board-wb-tags'));
					for (const tag of wb.tag_categories.slice(0, 6)) {
						append(tags, $('.ade-board-wb-tag', {}, tag));
					}
				}
				bindCardActivate(card, this.contentDisposables, () => {
					this.callbacks.onOpenWhiteboard(wb, card);
				});
			}
		}
	}
}
