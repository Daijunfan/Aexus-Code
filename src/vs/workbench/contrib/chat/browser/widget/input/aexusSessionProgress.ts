/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../../../base/common/async.js';
import { Disposable } from '../../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../../base/common/uri.js';
import { localize } from '../../../../../../nls.js';
import { ICommandService } from '../../../../../../platform/commands/common/commands.js';
import './media/aexusSessionProgress.css';

interface SessionProgress {
	readonly activity: 'running' | 'waiting';
	readonly goal?: string;
	readonly focus?: string;
	readonly startedAt?: number;
	readonly steps?: readonly { title: string; status: 'done' | 'in_progress' | 'pending' }[];
}

function elapsed(start: number): string {
	const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
	const minutes = Math.floor(seconds / 60);
	return [minutes >= 60 ? Math.floor(minutes / 60) + 'h' : '', minutes ? minutes % 60 + 'm' : '', seconds % 60 + 's'].filter(Boolean).join(' ');
}

function dots(): HTMLElement {
	return $('span.aexus-step-dots', { 'aria-hidden': 'true' }, $('span'), $('span'), $('span'), $('span'));
}

/** One view of the owning engine's plan. It never starts or resumes a turn. */
export class AexusSessionProgress extends Disposable {
	readonly domNode = $('.aexus-session-progress');
	private readonly goal = append(this.domNode, $('.aexus-progress-goal', {}, $('span.codicon.codicon-target', { 'aria-hidden': 'true' })));
	private readonly objective = append(this.goal, $('span.aexus-progress-label'));
	private readonly list = append(this.domNode, $('ol.aexus-progress-steps'));
	private readonly summary = append(this.domNode, $('button.aexus-progress-summary', { type: 'button' })) as HTMLButtonElement;
	private readonly label = $('span.aexus-progress-label');
	private readonly duration = $('span.aexus-progress-elapsed');
	private readonly toggle = $('span.codicon', { 'aria-hidden': 'true' });
	private readonly poll = this._register(new RunOnceScheduler(() => void this.read(), 1000));
	private resource?: URI;
	private visible = true;
	private collapsed = false;
	private signature?: string;
	private expandedTitle = '';

	constructor(@ICommandService private readonly commands: ICommandService) {
		super();
		this.domNode.hidden = true;
		this.summary.append(this.label, this.duration, this.toggle);
		this._register(addDisposableListener(this.summary, EventType.CLICK, () => {
			this.collapsed = !this.collapsed;
			this.showSteps();
		}));
		this._register(addDisposableListener(this.summary, EventType.KEY_DOWN, e => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				e.stopPropagation();
				if (!e.repeat) { this.summary.click(); }
			}
		}));
	}

	update(resource: URI | undefined): void {
		if (!resource?.scheme.startsWith('aexus-')) { resource = undefined; }
		if (this.resource?.toString() !== resource?.toString()) {
			this.resource = resource;
			this.domNode.classList.toggle('antigravity', resource?.scheme === 'aexus-antigravity');
			this.domNode.classList.toggle('codex', resource?.scheme === 'aexus-codex');
			this.summary.querySelector('.aexus-step-dots')?.remove();
			if (resource?.scheme === 'aexus-antigravity') { this.summary.prepend(dots()); }
			this.poll.cancel();
			this.render(undefined);
		}
		if (this.visible && resource) { this.poll.schedule(0); }
	}

	setVisible(visible: boolean): void {
		this.visible = visible;
		if (visible && this.resource) { this.poll.schedule(0); }
		else { this.poll.cancel(); }
	}

	private async read(): Promise<void> {
		const resource = this.resource;
		if (!resource || !this.visible) { return; }
		if (!this.domNode.parentElement?.getClientRects().length) { this.poll.schedule(2000); return; }
		try {
			const snapshot = await this.commands.executeCommand<SessionProgress | undefined>('aexus.agentEngines.sessionProgress', resource);
			if (this._store.isDisposed || resource !== this.resource || !this.visible) { return; }
			this.render(snapshot);
			this.poll.schedule(snapshot ? 1000 : 2200);
		} catch {
			// The provider may still be activating when an editor is restored.
			if (!this._store.isDisposed && resource === this.resource && this.visible) { this.poll.schedule(2000); }
		}
	}

	private render(state: SessionProgress | undefined): void {
		if (!state) {
			this.domNode.hidden = true;
			this.signature = undefined;
			this.collapsed = false;
			return;
		}

		const antigravity = this.resource?.scheme === 'aexus-antigravity';
		const codex = this.resource?.scheme === 'aexus-codex';
		this.domNode.hidden = false;
		this.duration.textContent = antigravity && state.startedAt ? elapsed(state.startedAt) : '';
		const signature = JSON.stringify(state);
		if (signature === this.signature) { return; }
		this.signature = signature;

		this.goal.hidden = !state.goal;
		this.objective.textContent = state.goal ?? '';
		this.goal.title = state.goal ? localize('activeGoal', "Pursuing goal: {0}", state.goal) : '';
		const steps = state.steps ?? [];
		const current = steps.find(step => step.status === 'in_progress');
		const waiting = state.activity === 'waiting';
		this.domNode.classList.toggle('waiting', waiting);
		const status = waiting ? localize('engineWaiting', "Waiting") : localize('engineRunning', "Working");
		const focus = state.focus || current?.title;
		this.summary.hidden = !steps.length && !focus;
		if (antigravity) {
			this.summary.title = focus ? status + ' · ' + focus : status;
			this.expandedTitle = current && current.title === focus
				? localize('engineStepCount', "Step {0} of {1}", steps.indexOf(current) + 1, steps.length)
				: focus || status;
			if (waiting && focus) { this.expandedTitle = status + ' · ' + this.expandedTitle; }
		} else {
			const done = steps.filter(step => step.status === 'done').length;
			this.expandedTitle = !steps.length ? focus ?? '' : steps.length === 1
				? localize('onePlanTask', "{0} out of 1 task completed", done)
				: localize('planTasks', "{0} out of {1} tasks completed", done, steps.length);
			this.summary.title = this.expandedTitle;
		}

		clearNode(this.list);
		for (const [index, step] of steps.entries()) {
			const row = append(this.list, $('li.' + step.status, { title: step.title }));
			const active = step.status === 'in_progress';
			if (antigravity && active) {
				append(row, dots());
			} else {
				const icon = active ? 'loading' : step.status === 'done' ? 'pass' : 'circle-large-outline';
				append(row, $('span.codicon.codicon-' + icon, { 'aria-hidden': 'true' }));
			}
			if (codex) { append(row, $('span.aexus-step-number', { 'aria-hidden': 'true' }, `${index + 1}.`)); }
			append(row, $('span.aexus-progress-label', {}, step.title));
			const description = step.status === 'done' ? localize('stepDone', "Completed") : step.status === 'pending' ? localize('stepTodo', "Pending") : status;
			row.setAttribute('aria-label', description + ' · ' + step.title);
		}
		this.showSteps();
	}

	private showSteps(): void {
		const hasSteps = this.list.childElementCount > 0;
		this.list.hidden = !hasSteps || this.collapsed;
		this.label.textContent = this.collapsed ? this.summary.title : this.expandedTitle;
		this.summary.disabled = !hasSteps;
		this.toggle.hidden = !hasSteps;
		this.toggle.className = 'codicon ' + (this.collapsed ? 'codicon-chevron-right' : 'codicon-chevron-down');
		this.summary.setAttribute('aria-expanded', String(!this.list.hidden));
		if (hasSteps) {
			this.summary.setAttribute('aria-label', (this.collapsed ? localize('expandPlan', "Expand plan summary") : localize('collapsePlan', "Collapse plan summary")) + ' · ' + this.label.textContent);
		} else {
			this.summary.removeAttribute('aria-label');
		}
		const active = this.list.querySelector<HTMLElement>('.in_progress');
		this.domNode.classList.toggle('show-summary-dots', !active || this.list.hidden);
		if (active && !this.list.hidden) {
			this.list.scrollTop = active.offsetTop - (this.list.clientHeight - active.offsetHeight) / 2;
		}
	}
}
