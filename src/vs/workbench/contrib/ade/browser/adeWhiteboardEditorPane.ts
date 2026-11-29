/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append, Dimension } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IAdeControlCenterService } from '../../../../platform/ade/common/adeControlCenterIpc.js';
import { IAdeProjectSnapshot } from '../../../../platform/ade/common/adeModels.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IMarkdownRendererService } from '../../../../platform/markdown/browser/markdownRenderer.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorOpenContext, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IAdeProjectsService } from '../common/ade.js';
import { adeBi } from '../common/adeLocalization.js';
import { AdeMissionHostCatalog } from './adeMissionHostCatalog.js';
import { AdeWhiteboardViewController, WhiteboardPopoverTab } from './adeWhiteboardPopover.js';

export const ADE_WHITEBOARD_SCHEME = 'ade-whiteboard';
export const ADE_WHITEBOARD_EDITOR_PANE_ID = 'workbench.editor.adeWhiteboard';
export const ADE_WHITEBOARD_EDITOR_INPUT_ID = 'workbench.input.adeWhiteboard';

export function buildAdeWhiteboardUri(projectId: string, boardId: string): URI {
	return URI.from({
		scheme: ADE_WHITEBOARD_SCHEME,
		authority: encodeURIComponent(projectId.trim()),
		path: `/${encodeURIComponent(boardId.trim())}`,
	});
}

export function parseAdeWhiteboardUri(uri: URI | undefined): { readonly projectId: string; readonly boardId: string } | undefined {
	if (!uri || uri.scheme !== ADE_WHITEBOARD_SCHEME) {
		return undefined;
	}
	const projectId = decodeURIComponent((uri.authority || '').trim());
	const boardId = decodeURIComponent(uri.path.replace(/^\/+/, '').trim());
	if (!projectId || !boardId) {
		return undefined;
	}
	return { projectId, boardId };
}

export interface ISerializedAdeWhiteboardEditorInput {
	readonly projectId: string;
	readonly boardId: string;
	readonly boardName?: string;
	readonly initialTab?: WhiteboardPopoverTab;
	readonly initialTag?: string;
}

export class AdeWhiteboardEditorInput extends EditorInput {
	static readonly ID = ADE_WHITEBOARD_EDITOR_INPUT_ID;

	override readonly resource: URI;
	private _boardName: string;

	constructor(
		readonly projectId: string,
		readonly boardId: string,
		boardName?: string,
		readonly initialTab?: WhiteboardPopoverTab,
		readonly initialTag?: string,
	) {
		super();
		this.resource = buildAdeWhiteboardUri(projectId, boardId);
		this._boardName = (boardName ?? '').trim() || boardId;
	}

	get boardName(): string {
		return this._boardName;
	}

	setBoardName(name: string): void {
		const clean = name.trim();
		if (clean && clean !== this._boardName) {
			this._boardName = clean;
			this._onDidChangeLabel.fire();
		}
	}

	override get typeId(): string {
		return AdeWhiteboardEditorInput.ID;
	}

	override getName(): string {
		return adeBi(
			localize('adeWhiteboardEditorTitle', "Whiteboard: {0}", this._boardName),
			'白板：{0}',
			this._boardName,
		);
	}

	override getIcon(): ThemeIcon {
		return Codicon.notebook;
	}

	override matches(other: EditorInput): boolean {
		return other instanceof AdeWhiteboardEditorInput
			&& other.projectId === this.projectId
			&& other.boardId === this.boardId;
	}
}

export class AdeWhiteboardEditorSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean {
		return input instanceof AdeWhiteboardEditorInput;
	}

	serialize(input: EditorInput): string | undefined {
		if (!(input instanceof AdeWhiteboardEditorInput)) {
			return undefined;
		}
		const payload: ISerializedAdeWhiteboardEditorInput = {
			projectId: input.projectId,
			boardId: input.boardId,
			boardName: input.boardName,
			...(input.initialTab ? { initialTab: input.initialTab } : {}),
			...(input.initialTag ? { initialTag: input.initialTag } : {}),
		};
		return JSON.stringify(payload);
	}

	deserialize(instantiationService: IInstantiationService, raw: string): EditorInput | undefined {
		try {
			const parsed = JSON.parse(raw) as Partial<ISerializedAdeWhiteboardEditorInput> | null;
			if (!parsed || typeof parsed.projectId !== 'string' || typeof parsed.boardId !== 'string') {
				return undefined;
			}
			const projectId = parsed.projectId.trim();
			const boardId = parsed.boardId.trim();
			if (!projectId || !boardId) {
				return undefined;
			}
			const validTab: WhiteboardPopoverTab | undefined = parsed.initialTab === 'items' || parsed.initialTab === 'notes' || parsed.initialTab === 'settings'
				? parsed.initialTab
				: undefined;
			return instantiationService.createInstance(
				AdeWhiteboardEditorInput,
				projectId,
				boardId,
				typeof parsed.boardName === 'string' ? parsed.boardName : undefined,
				validTab,
				typeof parsed.initialTag === 'string' ? parsed.initialTag : undefined,
			);
		} catch {
			return undefined;
		}
	}
}

/**
 * Persistent split-view Whiteboard Workbench EditorPane.
 * Shares `AdeWhiteboardViewController` with `AdeWhiteboardPopover` and survives window restarts
 * via `AdeWhiteboardEditorSerializer`.
 */
export class AdeWhiteboardEditorPane extends EditorPane {
	static readonly ID = ADE_WHITEBOARD_EDITOR_PANE_ID;

	private rootEl!: HTMLElement;
	private contentEl!: HTMLElement;
	private controller: AdeWhiteboardViewController | undefined;
	private hostCatalog: AdeMissionHostCatalog | undefined;
	private currentSnapshot: IAdeProjectSnapshot | undefined;
	private readonly inputDisposables = this._register(new DisposableStore());

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService private readonly storageServiceRef: IStorageService,
		@IAdeControlCenterService private readonly controlCenterService: IAdeControlCenterService,
		@IAdeProjectsService private readonly projectsService: IAdeProjectsService,
		@IEditorService private readonly editorService: IEditorService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
		@INotificationService private readonly notificationService: INotificationService,
		@IAdeCloudHostBackendService private readonly cloudHostService: IAdeCloudHostBackendService,
		@IMarkdownRendererService private readonly markdownRendererService: IMarkdownRendererService,
		@IFileDialogService private readonly fileDialogService: IFileDialogService,
	) {
		super(AdeWhiteboardEditorPane.ID, group, telemetryService, themeService, storageServiceRef);
	}

	protected createEditor(parent: HTMLElement): void {
		this.rootEl = append(parent, $('.ade-whiteboard-editor-pane', {
			'data-ade-whiteboard-editor': 'true',
		}));
		this.rootEl.style.display = 'flex';
		this.rootEl.style.flexDirection = 'column';
		this.rootEl.style.height = '100%';
		this.rootEl.style.overflow = 'auto';
		this.rootEl.style.padding = '12px 16px';
		this.rootEl.style.boxSizing = 'border-box';

		this.contentEl = append(this.rootEl, $('.ade-whiteboard-editor-content'));
		this.hostCatalog = this._register(new AdeMissionHostCatalog(
			this.storageServiceRef,
			undefined,
			this.cloudHostService,
			undefined,
			this.controlCenterService,
		));
		this.controller = this._register(new AdeWhiteboardViewController({
			container: this.contentEl,
			portalContainer: this.rootEl,
			mode: 'editor',
			controlCenterService: this.controlCenterService,
			hostCatalog: this.hostCatalog,
			markdownRendererService: this.markdownRendererService,
			fileDialogService: this.fileDialogService,
			editorService: this.editorService,
			delegate: {
				getProjectId: () => this.input instanceof AdeWhiteboardEditorInput ? this.input.projectId : undefined,
				getProjectSnapshot: () => this.currentSnapshot,
				getWorkspaceRootUri: () => {
					if (!(this.input instanceof AdeWhiteboardEditorInput)) {
						return undefined;
					}
					return this.projectsService.getFolderForProjectPage(this.input.projectId)?.uri;
				},
				getTmpDirUri: () => {
					const envWithTmp = this.environmentService as unknown as { readonly tmpDir?: URI };
					return envWithTmp.tmpDir ?? URI.file('/tmp');
				},
				onFeedback: (msg, kind) => {
					if (kind === 'error') {
						this.notificationService.error(msg);
					} else {
						this.notificationService.status(msg, { hideAfter: 2500 });
					}
				},
				onDidMutateWhiteboard: () => {
					void this.refreshSnapshotAndBoard();
				},
			},
			onRequestClose: () => {
				if (this.input) {
					void this.group.closeEditor(this.input);
				}
			},
		}));
	}

	override async setInput(input: EditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this.inputDisposables.clear();
		if (!(input instanceof AdeWhiteboardEditorInput) || !this.controller) {
			return;
		}
		this.inputDisposables.add(this.controlCenterService.onDidChangeProject(ev => {
			if (ev.projectId === input.projectId) {
				void this.refreshSnapshotAndBoard();
			}
		}));
		await this.refreshSnapshotAndBoard(input.initialTab, input.initialTag);
	}

	private async refreshSnapshotAndBoard(initialTab?: WhiteboardPopoverTab, initialTag?: string): Promise<void> {
		if (!(this.input instanceof AdeWhiteboardEditorInput) || !this.controller) {
			return;
		}
		const { projectId, boardId } = this.input;
		try {
			this.currentSnapshot = await this.controlCenterService.getProjectSnapshot(projectId);
			const matched = this.currentSnapshot?.whiteboards.find(w => w.board_id === boardId);
			if (matched) {
				this.input.setBoardName(matched.name);
			}
		} catch {
			// Keep previous snapshot on transient error
		}
		await this.controller.loadBoard(projectId, boardId, {
			initialTab,
			initialTag,
			preserveStateIfSame: true,
		});
	}

	override clearInput(): void {
		this.inputDisposables.clear();
		this.currentSnapshot = undefined;
		this.controller?.clear();
		super.clearInput();
	}

	override layout(dimension: Dimension): void {
		if (this.rootEl) {
			this.rootEl.style.width = `${dimension.width}px`;
			this.rootEl.style.height = `${dimension.height}px`;
		}
	}
}

/**
 * Helper to open any whiteboard in a persistent split `AdeWhiteboardEditorPane`.
 */
export async function openAdeWhiteboardInEditor(
	editorService: IEditorService,
	instantiationService: IInstantiationService,
	options: {
		readonly projectId: string;
		readonly boardId: string;
		readonly boardName?: string;
		readonly initialTab?: WhiteboardPopoverTab;
		readonly initialTag?: string;
		readonly side?: boolean;
	},
): Promise<void> {
	const input = instantiationService.createInstance(
		AdeWhiteboardEditorInput,
		options.projectId,
		options.boardId,
		options.boardName,
		options.initialTab,
		options.initialTag,
	);
	await editorService.openEditor(input, { pinned: true }, options.side !== false ? SIDE_GROUP : undefined);
}

let whiteboardEditorRegistered = false;

/**
 * Clean 1-line registration hook for `ade.contribution.ts`.
 */
export function registerAdeWhiteboardEditorPane(): void {
	if (whiteboardEditorRegistered) {
		return;
	}
	whiteboardEditorRegistered = true;

	Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
		EditorPaneDescriptor.create(
			AdeWhiteboardEditorPane,
			AdeWhiteboardEditorPane.ID,
			localize('adeWhiteboardEditorPaneName', "ADE Whiteboard"),
		),
		[new SyncDescriptor(AdeWhiteboardEditorInput)],
	);

	Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(
		AdeWhiteboardEditorInput.ID,
		AdeWhiteboardEditorSerializer,
	);
}
