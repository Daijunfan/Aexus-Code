/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType, getWindow } from '../../../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../../../base/common/async.js';
import { Disposable } from '../../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../../base/common/uri.js';
import { localize } from '../../../../../../nls.js';
import { ICommandService } from '../../../../../../platform/commands/common/commands.js';

interface PlanWindow {
	readonly group?: string;
	readonly windowMinutes: number;
	readonly remainingPercent: number;
	readonly resetsAt?: number;
}

interface PlanQuota {
	readonly model?: string;
	readonly plan?: string;
	readonly host?: string;
	readonly windows: readonly PlanWindow[];
}

function percent(value: number): string {
	if (value > 0 && value < 0.1) { return '<0.1%'; }
	if (value < 100 && value > 99.9) { return '>99.9%'; }
	return Math.round(value * 10) / 10 + '%';
}

function windowLabel(minutes: number): string {
	if (minutes === 10080) { return localize('planWeek', "Weekly"); }
	return minutes % 60 === 0 ? minutes / 60 + 'h' : minutes + 'm';
}

// Prefer the active model's pool. When no model is known, only the detail
// panel can accurately distinguish multiple independent pools.
export function activePlanWindows(quota: PlanQuota): readonly PlanWindow[] {
	const { windows, model } = quota;
	if (new Set(windows.map(w => w.group)).size <= 1) { return windows; }
	const family = model?.match(/(?:^|[/:])(gemini|claude|gpt)(?:[- ]|$)/i)?.[1].toLowerCase();
	const matching = family ? windows.filter(w => w.group?.toLowerCase().includes(family)) : [];
	return matching.length ? matching : windows.filter(w => !w.group);
}

export class ChatPlanQuotaWidget extends Disposable {
	readonly domNode = $('button.chat-plan-quota', { type: 'button', 'aria-haspopup': 'dialog' });
	private readonly label = append(this.domNode, $('span.plan-label'));
	private readonly panel = $('.chat-plan-details', { popover: 'auto', role: 'dialog' });
	private readonly title = append(this.panel, $('.plan-title'));
	private readonly refresh = append(this.panel, $('button.codicon.codicon-refresh', {
		type: 'button', title: localize('planRefresh', "Refresh quota"), 'aria-label': localize('planRefresh', "Refresh quota")
	}));
	private readonly body = append(this.panel, $('.plan-body'));
	private readonly timer = this._register(new RunOnceScheduler(() => {
		if (this.domNode.getClientRects().length) { void this.load(); }
		else if (this.resource) { this.timer.schedule(); }
	}, 65_000));
	private resource?: URI;
	private quota?: PlanQuota;
	private retryOnMiss = false;
	private generation = 0;

	constructor(@ICommandService private readonly commands: ICommandService) {
		super();
		this.domNode.hidden = true;
		this._register(addDisposableListener(this.domNode, EventType.CLICK, e => {
			e.stopPropagation();
			if (this.panel.matches(':popover-open')) { this.panel.hidePopover(); return; }
			const host = this.domNode.closest('.interactive-session') ?? this.domNode.parentElement!;
			host.appendChild(this.panel);
			this.panel.showPopover();
			this.position();
			this.refresh.focus();
		}));
		// Keep Enter in the focused control instead of submitting the composer.
		for (const button of [this.domNode, this.refresh]) {
			this._register(addDisposableListener(button, EventType.KEY_DOWN, e => {
				if (e.key !== 'Enter' && e.key !== ' ') { return; }
				e.preventDefault();
				e.stopPropagation();
				if (!e.repeat) { button.click(); }
			}));
		}
		const observer = new ResizeObserver(() => this.position());
		this._register({ dispose: () => observer.disconnect() });
		this._register(addDisposableListener(this.panel, 'toggle', () => {
			const open = this.panel.matches(':popover-open');
			this.domNode.setAttribute('aria-expanded', String(open));
			if (open) { observer.observe(this.panel.parentElement!); }
			else { observer.disconnect(); }
		}));
		this._register(addDisposableListener(this.panel, EventType.KEY_DOWN, e => {
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.panel.hidePopover(); this.domNode.focus(); }
		}));
		this._register(addDisposableListener(this.refresh, EventType.CLICK, e => { e.stopPropagation(); void this.load(true); }));
	}

	update(resource: URI | undefined): void {
		if (resource?.scheme !== 'aexus-codex' && resource?.scheme !== 'aexus-antigravity') { resource = undefined; }
		if (this.resource?.toString() === resource?.toString()) {
			if (resource && !this.quota && this.timer.isScheduled()) { this.timer.schedule(0); }
			return;
		}
		this.generation++;
		this.timer.cancel();
		this.resource = resource;
		this.quota = undefined;
		this.retryOnMiss = true;
		this.domNode.hidden = !resource;
		if (this.panel.matches(':popover-open')) { this.panel.hidePopover(); }
		if (resource) { void this.load(); }
	}

	async load(force = false): Promise<void> {
		if (!this.resource) { return; }
		this.timer.cancel();
		const generation = ++this.generation;
		this.refresh.setAttribute('aria-busy', 'true');
		if (!this.quota) { this.render(true); }
		const quota = await this.commands.executeCommand<PlanQuota>('aexus.agentEngines.planQuota', this.resource, force).catch(() => undefined);
		if (this._store.isDisposed || generation !== this.generation) { return; }
		this.refresh.removeAttribute('aria-busy');
		this.quota = quota;
		this.render(false);
		// History can restore before the extension has registered the command or its session.
		this.timer.schedule(!quota && this.retryOnMiss ? 3_000 : undefined);
		this.retryOnMiss = false;
	}

	private position(): void {
		if (!this.panel.matches(':popover-open')) { return; }
		const anchor = this.domNode.getBoundingClientRect();
		const host = this.panel.parentElement!.getBoundingClientRect();
		const win = getWindow(this.domNode);
		const available = host.width - 24;
		this.panel.style.width = Math.min(290, Math.max(0, available)) + 'px';
		this.panel.style.maxHeight = Math.max(90, anchor.top - host.top - 12) + 'px';
		this.panel.style.left = Math.max(8, host.left + 8, Math.min(anchor.right, win.innerWidth - 8) - this.panel.offsetWidth) + 'px';
		this.panel.style.top = Math.max(8, anchor.top - this.panel.offsetHeight - 7) + 'px';
	}

	private render(loading: boolean): void {
		const quota = this.quota;
		const engine = this.resource?.scheme === 'aexus-codex' ? 'Codex' : 'Antigravity';
		const active = quota ? activePlanWindows(quota).toSorted((a, b) => a.windowMinutes - b.windowMinutes) : [];
		const name = localize('planRemaining', "Plan remaining");
		clearNode(this.label);
		if (active.length) {
			const limiting = active.reduce((a, b) => a.remainingPercent <= b.remainingPercent ? a : b);
			for (const w of active) {
				const item = append(this.label, $('span.plan-window'));
				item.classList.toggle('limiting', w === limiting);
				item.classList.toggle('low', w.remainingPercent < 15);
				append(item, $('span.plan-period', {}, w.windowMinutes === 10080 ? '7d' : windowLabel(w.windowMinutes)));
				const meter = append(item, $('span.plan-meter', { 'aria-hidden': 'true' }));
				append(meter, $('span')).style.width = w.remainingPercent + '%';
				append(item, $('span.plan-value', {}, percent(w.remainingPercent)));
			}
		} else {
			append(this.label, $('span.codicon.codicon-dashboard', { 'aria-hidden': 'true' }));
		}
		this.title.textContent = [engine, quota?.plan && quota.plan[0].toUpperCase() + quota.plan.slice(1), quota?.host].filter(Boolean).join(' · ');
		this.panel.setAttribute('aria-label', engine + ' · ' + name);
		const summary = [engine + ' · ' + name];
		clearNode(this.body);
		if (!quota) {
			const note = loading ? localize('planLoading', "Checking quota…") : localize('planUnavailable', "Quota unavailable. Check the CLI login and plan, then refresh.");
			append(this.body, $('.plan-note', {}, note));
			summary.push(note);
		} else {
			for (const group of new Set(quota.windows.map(w => w.group))) {
				const selected = active.some(w => w.group === group);
				const heading = append(this.body, $('.plan-group', {}, group || name));
				if (selected && group) { append(heading, $('span.codicon.codicon-check')); }
				const windows = quota.windows.filter(w => w.group === group).sort((a, b) => a.windowMinutes - b.windowMinutes);
				for (const w of windows) {
					const row = append(this.body, $('.plan-row'));
					const time = windowLabel(w.windowMinutes);
					append(row, $('span', {}, time));
					append(row, $('strong', {}, localize('planLeft', "{0} left", percent(w.remainingPercent))));
					const bar = append(this.body, $('.plan-track'));
					append(bar, $('span')).style.width = w.remainingPercent + '%';
					if (w.resetsAt) {
						const reset = new Date(w.resetsAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
						append(this.body, $('.plan-note', {}, localize('planReset', "Resets {0}", reset)));
					}
					if (selected || !active.length) { summary.push([group, time, percent(w.remainingPercent)].filter(Boolean).join(' · ')); }
				}
			}
		}
		this.domNode.title = summary.join('\n');
		this.domNode.setAttribute('aria-label', summary.join(', '));
		this.position();
	}

	override dispose(): void {
		this.panel.remove();
		super.dispose();
	}
}
