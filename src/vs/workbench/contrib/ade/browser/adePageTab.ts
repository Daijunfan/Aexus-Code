/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { $, append } from '../../../../base/browser/dom.js';
import { URI } from '../../../../base/common/uri.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { adeBi } from '../common/adeLocalization.js';
import { IAdeEngineSession, IAdeSessionsService } from './adeSessionsService.js';

// Category tabs are lightweight references until selected. The original extension owns
// the actual conversation, including drafts and the in-flight turn.
export class AdePageTab extends EditorInput {
	static readonly ID = 'workbench.input.adePageTab';
	override get typeId() { return AdePageTab.ID; }
	readonly resource: URI;

	constructor(readonly session: IAdeEngineSession, @IAdeSessionsService private readonly sessions: IAdeSessionsService) {
		super();
		this.resource = URI.from({ scheme: 'aexus-page-tab', path: '/' + session.engineId, query: session.resource.toString() });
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

	override getName() { return this.sessions.getSessionTitle?.(this.session.resource) || this.session.label; }
	override getIcon() { return this.sessions.getIcon(this.session.engineId); }
	override matches(other: EditorInput) { return other instanceof AdePageTab && this.resource.toString() === other.resource.toString(); }
}

export class AdePageTabSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput) { return input instanceof AdePageTab; }
	serialize(input: AdePageTab) {
		const { resource, projectUri, label, engineId, nativeId, provisional } = input.session;
		return JSON.stringify({ resource, projectUri, label, engineId, nativeId, provisional });
	}
	deserialize(factory: IInstantiationService, text: string) {
		const session = JSON.parse(text);
		return factory.createInstance(AdePageTab, { ...session, resource: URI.revive(session.resource), projectUri: URI.revive(session.projectUri) });
	}
}

export class AdePageTabPane extends EditorPane {
	static readonly ID = 'workbench.editor.adePageTab';
	constructor(group: IEditorGroup, @ICommandService private readonly commands: ICommandService, @ITelemetryService telemetry: ITelemetryService, @IThemeService theme: IThemeService, @IStorageService storage: IStorageService) {
		super(AdePageTabPane.ID, group, telemetry, theme, storage);
	}
	protected createEditor(parent: HTMLElement): void {
		const button = append(parent, $('button.ade-page-retry', { type: 'button' }, adeBi('Open session', '打开会话')));
		button.onclick = () => this.commands.executeCommand('aexus.pages', 'retry');
	}
	layout(): void { }
}

