/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, Dimension, EventType, findParentWithClass, getWindow } from '../../../../base/browser/dom.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { ExtensionKeyedWebviewOriginStore, IOverlayWebview, IWebviewService, WebviewContentPurpose } from '../../webview/browser/webview.js';
import { WebviewWindowDragMonitor } from '../../webview/browser/webviewWindowDragMonitor.js';
import { IWebviewViewService, WebviewView } from '../../webviewView/browser/webviewViewService.js';
import { ADE_SESSION_SCHEME, IAdeProjectsService } from '../common/ade.js';
import { IAdeSessionsService } from './adeSessionsService.js';

export class AdeExtensionWebviewEditorInput extends EditorInput {
	static readonly ID = 'workbench.input.adeExtensionWebview';
	private _projectId: string | undefined;
	private _resource: URI;

	private static buildResource(projectId: string | undefined, agentId: string): URI {
		const trimmedProjectId = projectId?.trim();
		return URI.from({
			scheme: ADE_SESSION_SCHEME,
			authority: 'native-webview',
			path: trimmedProjectId ? `/${trimmedProjectId}/${agentId}` : `/${agentId}`,
		});
	}

	constructor(
		readonly agentId: string,
		readonly viewId: string,
		readonly extensionId: string,
		readonly engineId: string,
		@IAdeProjectsService private readonly projects: IAdeProjectsService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
	) {
		super();
		this._resource = AdeExtensionWebviewEditorInput.buildResource(undefined, agentId);
		this._register(projects.onDidChange(() => this._onDidChangeLabel.fire()));
		if (typeof sessions?.onDidChangeEngines === 'function') {
			this._register(sessions.onDidChangeEngines(() => this._onDidChangeLabel.fire()));
		}
	}

	override get resource(): URI {
		return this._resource;
	}

	get projectId(): string | undefined {
		return this._projectId;
	}

	setProjectId(projectId: string | undefined): this {
		const next = projectId?.trim() || undefined;
		const nextResource = AdeExtensionWebviewEditorInput.buildResource(next, this.agentId);
		if (this._projectId !== next || this._resource.toString() !== nextResource.toString()) {
			this._projectId = next;
			this._resource = nextResource;
			this._onDidChangeLabel.fire();
		}
		return this;
	}

	override get typeId(): string {
		return AdeExtensionWebviewEditorInput.ID;
	}

	override getName(): string {
		return this.projects.getAgent(this.agentId, this.projectId)?.label ?? localize('agentNativeSession', "Agent Session");
	}

	override getIcon(): ThemeIcon | URI | undefined {
		return this.sessions.getIcon(this.engineId);
	}

	override matches(other: EditorInput): boolean {
		return other instanceof AdeExtensionWebviewEditorInput
			&& other.agentId === this.agentId
			&& other.viewId === this.viewId
			&& (this.projectId ?? '') === (other.projectId ?? '');
	}
}

interface ISerializedExtensionWebview {
	readonly agentId: string;
	readonly viewId: string;
	readonly extensionId: string;
	readonly engineId: string;
	readonly projectId?: string;
}

export class AdeExtensionWebviewEditorSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean {
		return input instanceof AdeExtensionWebviewEditorInput;
	}

	serialize(input: EditorInput): string | undefined {
		if (!(input instanceof AdeExtensionWebviewEditorInput)) {
			return undefined;
		}
		const payload: ISerializedExtensionWebview = {
			agentId: input.agentId,
			viewId: input.viewId,
			extensionId: input.extensionId,
			engineId: input.engineId,
			...(input.projectId ? { projectId: input.projectId } : {}),
		};
		return JSON.stringify(payload);
	}

	deserialize(instantiationService: IInstantiationService, raw: string): EditorInput | undefined {
		try {
			const parsed = JSON.parse(raw) as ISerializedExtensionWebview;
			if (!parsed.agentId || !parsed.viewId || !parsed.extensionId || parsed.agentId.startsWith('__aexus_')) {
				return undefined;
			}
			const input = instantiationService.createInstance(AdeExtensionWebviewEditorInput, parsed.agentId, parsed.viewId, parsed.extensionId, parsed.engineId ?? '');
			const restoredProjectId = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
			if (restoredProjectId) {
				input.setProjectId(restoredProjectId);
			}
			return input;
		} catch {
			return undefined;
		}
	}
}

export class AdeExtensionWebviewEditorPane extends EditorPane {
	static readonly ID = 'workbench.editor.adeExtensionWebview';
	private static originStore?: ExtensionKeyedWebviewOriginStore;

	private static getOriginStore(storageService: IStorageService): ExtensionKeyedWebviewOriginStore {
		this.originStore ??= new ExtensionKeyedWebviewOriginStore('webviewViews.origins', storageService);
		return this.originStore;
	}

	private container!: HTMLElement;
	private rootContainer: HTMLElement | undefined;
	private readonly webview = this._register(new MutableDisposable<IOverlayWebview>());
	private readonly inputDisposables = this._register(new DisposableStore());
	private readonly visibilityEmitter = this._register(new Emitter<boolean>());
	private readonly disposeEmitter = this._register(new Emitter<void>());
	private activeViewKey: string | undefined;
	private isTearingDown = false;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService private readonly storageService: IStorageService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@IWebviewService private readonly webviewService: IWebviewService,
		@IWebviewViewService private readonly webviewViewService: IWebviewViewService,
	) {
		super(AdeExtensionWebviewEditorPane.ID, group, telemetryService, themeService, storageService);
	}

	protected createEditor(parent: HTMLElement): void {
		this.container = append(parent, $('.ade-native-webview-host', { tabindex: 0, role: 'document' }));
		this._register(addDisposableListener(this.container, EventType.FOCUS, event => {
			if (event.target === this.container) {
				this.webview.value?.focus();
			}
		}));
	}

	override async setInput(input: AdeExtensionWebviewEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		const nextKey = `${input.projectId ?? ''}:${input.agentId}:${input.viewId}`;
		if (this.activeViewKey === nextKey && this.webview.value) {
			this.webview.value.claim(this, getWindow(this.container), undefined);
			this.layoutWebview();
			return;
		}

		this.teardownWebview();
		this.activeViewKey = nextKey;

		const extId = new ExtensionIdentifier(input.extensionId);
		const origin = AdeExtensionWebviewEditorPane.getOriginStore(this.storageService).getOrigin(input.viewId, extId);
		const overlay = this.webviewService.createWebviewOverlay({
			origin,
			providedViewType: input.viewId,
			title: input.getName(),
			options: { purpose: WebviewContentPurpose.WebviewView, retainContextWhenHidden: true },
			contentOptions: {},
			extension: { id: extId },
		});
		const stateKey = `aexus.ade.webviewState.${input.projectId ? `${input.projectId}.` : ''}${input.agentId}.${input.viewId}`;
		overlay.state = this.storageService.get(stateKey, StorageScope.PROFILE);
		this.webview.value = overlay;
		this.inputDisposables.add(toDisposable(() => overlay.release(this)));
		this.inputDisposables.add(overlay.onDidUpdateState(() => {
			if (overlay.state !== undefined) {
				this.storageService.store(stateKey, overlay.state, StorageScope.PROFILE, StorageTarget.MACHINE);
			}
		}));
		this.inputDisposables.add(new WebviewWindowDragMonitor(getWindow(this.container), () => this.webview.value));

		overlay.claim(this, getWindow(this.container), undefined);
		this.layoutWebview();

		const cts = this.inputDisposables.add(new CancellationTokenSource(token));
		this.inputDisposables.add(toDisposable(() => cts.cancel()));

		try {
			await this.extensionService.activateByEvent(`onView:${input.viewId}`);
			if (cts.token.isCancellationRequested) {
				return;
			}

			let currentTitle: string | undefined = input.getName();
			let currentDescription: string | undefined;
			const webviewView: WebviewView = {
				webview: overlay,
				onDidChangeVisibility: this.visibilityEmitter.event,
				onDispose: this.disposeEmitter.event,
				get title() { return currentTitle; },
				set title(val: string | undefined) { currentTitle = val; },
				get description() { return currentDescription; },
				set description(val: string | undefined) { currentDescription = val; },
				get badge() { return undefined; },
				set badge(_val) { },
				dispose: () => this.resetWebviewState(),
				show: () => overlay.focus(),
			};

			await this.webviewViewService.resolve(input.viewId, webviewView, cts.token);
		} catch {
			// Ignore resolution or activation cancellation errors while switching editors.
		}
		this.layoutWebview();
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		this.visibilityEmitter.fire(visible);
		if (visible) {
			this.webview.value?.claim(this, getWindow(this.container), undefined);
			this.layoutWebview();
		} else {
			this.webview.value?.release(this);
		}
	}

	private resetWebviewState(): void {
		this.activeViewKey = undefined;
		this.inputDisposables.clear();
		this.webview.clear();
	}

	private teardownWebview(): void {
		if (this.isTearingDown) {
			return;
		}
		const hadWebview = Boolean(this.webview.value || this.activeViewKey);
		this.isTearingDown = true;
		try {
			if (hadWebview) {
				this.disposeEmitter.fire();
			}
			this.resetWebviewState();
		} finally {
			this.isTearingDown = false;
		}
	}

	override clearInput(): void {
		this.teardownWebview();
		super.clearInput();
	}

	override focus(): void {
		this.webview.value?.focus();
	}

	private layoutWebview(): void {
		const overlay = this.webview.value;
		if (!this.container || !overlay) {
			return;
		}
		if (!this.rootContainer || !this.rootContainer.isConnected) {
			this.rootContainer = findParentWithClass(this.container, 'monaco-scrollable-element') ?? undefined;
		}
		overlay.setAnchorElement(this.container, this.rootContainer);
	}

	layout(dimension: Dimension): void {
		this.container.style.width = `${dimension.width}px`;
		this.container.style.height = `${dimension.height}px`;
		this.layoutWebview();
	}

	override dispose(): void {
		this.teardownWebview();
		super.dispose();
	}
}
