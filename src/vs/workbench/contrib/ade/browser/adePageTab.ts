/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, append } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { URI } from '../../../../base/common/uri.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext, IEditorSerializer, Verbosity } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { adeBi } from '../common/adeLocalization.js';
import { IAdeEngineSession, IAdeSessionsService, isGenericSessionTitle } from './adeSessionsService.js';

// Category and hibernated tabs are lightweight references until selected. The original extension
// owns the actual conversation, including drafts and the in-flight turn.
export class AdePageTab extends EditorInput {
	static readonly ID = 'workbench.input.adePageTab';
	override get typeId() { return AdePageTab.ID; }
	readonly resource: URI;

	constructor(
		readonly session: IAdeEngineSession & { readonly hibernated?: boolean },
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
	) {
		super();
		this.resource = URI.from({ scheme: 'aexus-page-tab', path: '/' + session.engineId, query: session.resource.toString(), fragment: session.codexHostQuery ?? '' });
		if (sessions.onDidRenameSession) {
			this._register(sessions.onDidRenameSession(e => {
				if (e.resource.toString() === session.resource.toString()) { this._onDidChangeLabel.fire(); }
			}));
		}
		if (sessions.onDidChangeSessionTitle) {
			this._register(sessions.onDidChangeSessionTitle(resource => {
				if (resource.toString() === session.resource.toString()) { this._onDidChangeLabel.fire(); }
			}));
		}
		if (sessions.onDidChangeEngines) {
			this._register(sessions.onDidChangeEngines(() => this._onDidChangeLabel.fire()));
		}
	}

	override getName() {
		const svcTitle = this.sessions.getSessionTitle?.(this.session.resource)?.trim();
		if (svcTitle && !isGenericSessionTitle(svcTitle)) {
			return svcTitle;
		}
		if (this.session.label && !isGenericSessionTitle(this.session.label)) {
			return this.session.label;
		}
		return svcTitle || this.session.label;
	}
	override getTitle(verbosity?: Verbosity): string {
		const name = this.getName();
		if (verbosity === Verbosity.LONG || verbosity === Verbosity.MEDIUM) {
			return this.session.hibernated
				? `${name} · ${adeBi('Hibernated — click to resume', '已休眠 — 点击恢复')}`
				: name;
		}
		return name;
	}
	override getIcon() { return this.sessions.getIcon(this.session.engineId); }
	override matches(other: EditorInput) { return other instanceof AdePageTab && this.resource.toString() === other.resource.toString(); }
}

export class AdePageTabSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput) { return input instanceof AdePageTab; }
	serialize(input: AdePageTab) {
		const { resource, projectUri, engineId, nativeId, provisional, unmaterialized, customLabel, hibernated, codexHostQuery } = input.session;
		const label = input.getName() || input.session.label;
		return JSON.stringify({ resource, projectUri, label, engineId, nativeId, provisional, unmaterialized, customLabel, hibernated, codexHostQuery });
	}
	deserialize(factory: IInstantiationService, text: string) {
		const session = JSON.parse(text);
		return factory.createInstance(
			AdePageTab,
			{ ...session, resource: URI.revive(session.resource), projectUri: URI.revive(session.projectUri) },
		);
	}
}

export class AdePageTabPane extends EditorPane {
	static readonly ID = 'workbench.editor.adePageTab';
	private statusEl: HTMLElement | undefined;
	private retryBtn: HTMLButtonElement | undefined;
	private readonly showRetryTimer = this._register(new RunOnceScheduler(() => {
		if (this.statusEl) { this.statusEl.hidden = true; }
		if (this.retryBtn) { this.retryBtn.hidden = false; }
	}, 2500));

	constructor(group: IEditorGroup, @ICommandService private readonly commands: ICommandService, @ITelemetryService telemetry: ITelemetryService, @IThemeService theme: IThemeService, @IStorageService storage: IStorageService) {
		super(AdePageTabPane.ID, group, telemetry, theme, storage);
	}

	protected createEditor(parent: HTMLElement): void {
		const root = append(parent, $('.ade-page-tab-loading'));
		const status = this.statusEl = append(root, $('.ade-page-tab-resuming'));
		append(status, $('span.codicon.codicon-loading.codicon-modifier-spin', { 'aria-hidden': 'true' }));
		append(status, $('span', {}, adeBi('Resuming session…', '正在恢复会话…')));
		const button = this.retryBtn = append(root, $('button.ade-page-retry', { type: 'button' }, adeBi('Open session', '打开会话'))) as HTMLButtonElement;
		button.hidden = true;
		button.onclick = () => {
			this.showResumingState();
			void this.commands.executeCommand('aexus.pages', 'retry');
		};
	}

	private showResumingState(): void {
		if (this.statusEl) { this.statusEl.hidden = false; }
		if (this.retryBtn) { this.retryBtn.hidden = true; }
		this.showRetryTimer.schedule();
	}

	override async setInput(input: AdePageTab, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this.showResumingState();
	}

	override clearInput(): void {
		this.showRetryTimer.cancel();
		super.clearInput();
	}

	layout(): void { }
}

