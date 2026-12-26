/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getActiveElement, isHTMLElement } from '../../../../base/browser/dom.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { createDecorator, IInstantiationService, ServiceIdentifier } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IChatWidget, IChatWidgetService } from '../../chat/browser/chat.js';
import { IChatRequestVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { AdeExtensionWebviewEditorInput } from './adeSessionEditor.js';

export type AdeContextDropKind =
	| 'file'
	| 'selection'
	| 'diagnostic'
	| 'terminal'
	| 'browserElement'
	| 'diffNotes'
	| 'snippet';

export interface IAdeContextDropPayload {
	readonly kind: AdeContextDropKind;
	readonly title: string;
	readonly markdown: string;
	readonly resource?: URI;
	readonly range?: {
		readonly startLineNumber: number;
		readonly startColumn?: number;
		readonly endLineNumber: number;
		readonly endColumn?: number;
	};
	readonly value?: string;
	readonly id?: string;
}

export interface IAdeContextDropResult {
	readonly target: 'nativeChat' | 'clipboard';
	readonly delivered: boolean;
	readonly message: string;
}

export const IAdeContextDropService = createDecorator<IAdeContextDropService>('adeContextDropService');

export interface IAdeContextDropService {
	readonly _serviceBrand: undefined;
	/**
	 * Unified context delivery:
	 * - Visible native `IChatWidget` receives a structured context attachment chip (never auto-sends, never pops an empty sidebar).
	 * - Focused `AdeExtensionWebviewEditorPane` or external PTY copies structured Markdown to clipboard + status bar toast.
	 */
	deliverContext(payload: IAdeContextDropPayload): Promise<IAdeContextDropResult>;
}

function isWidgetVisible(widget: IChatWidget | undefined): widget is IChatWidget {
	if (!widget) {
		return false;
	}
	const domNode = (widget as unknown as { readonly domNode?: HTMLElement }).domNode;
	if (!domNode) {
		return true;
	}
	if (!domNode.isConnected) {
		return false;
	}
	if (domNode.hidden || domNode.style.display === 'none' || domNode.style.visibility === 'hidden') {
		return false;
	}
	return domNode.offsetParent !== null || domNode.getBoundingClientRect().width > 0;
}

function isTerminalFocused(): boolean {
	const active = getActiveElement();
	if (!active || !isHTMLElement(active)) {
		return false;
	}
	return Boolean(active.closest('.terminal-wrapper, .xterm, .xterm-helper-textarea'));
}

export class AdeContextDropService extends Disposable implements IAdeContextDropService {
	declare readonly _serviceBrand: undefined;

	private readonly chatWidgetService: IChatWidgetService | undefined;
	private readonly editorService: IEditorService | undefined;
	private readonly clipboardService: IClipboardService | undefined;
	private readonly notificationService: INotificationService | undefined;

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const tryGet = <T>(id: ServiceIdentifier<T>): T | undefined => instantiationService.invokeFunction(accessor => {
			try { return accessor.get(id); } catch { return undefined; }
		});
		this.chatWidgetService = tryGet(IChatWidgetService);
		this.editorService = tryGet(IEditorService);
		this.clipboardService = tryGet(IClipboardService);
		this.notificationService = tryGet(INotificationService);
	}

	async deliverContext(payload: IAdeContextDropPayload): Promise<IAdeContextDropResult> {
		const activeEditor = this.editorService?.activeEditor;
		const isExtensionWebviewFocused = activeEditor instanceof AdeExtensionWebviewEditorInput;

		if (!isExtensionWebviewFocused && !isTerminalFocused()) {
			const widget = this.findVisibleNativeChatWidget();
			if (widget) {
				const entry = this.buildAttachmentEntry(payload);
				widget.attachmentModel.addContext(entry);
				const message = localize('adeContextAttachedNative', "Attached context to Chat: {0}", payload.title);
				this.notificationService?.status(`$(paperclip) ${message}`, { hideAfter: 2600 });
				return { target: 'nativeChat', delivered: true, message };
			}
		}

		// Extension webview, focused PTY terminal, or no visible native chat widget -> clipboard + status toast.
		// Never auto-send and never force-open an empty sidebar ChatViewId.
		await this.clipboardService?.writeText(payload.markdown);
		const message = localize('adeContextCopiedClipboard', "Copied context to clipboard (paste into agent/PTY): {0}", payload.title);
		this.notificationService?.status(`$(clippy) ${message}`, { hideAfter: 3200 });
		return { target: 'clipboard', delivered: true, message };
	}

	private findVisibleNativeChatWidget(): IChatWidget | undefined {
		if (!this.chatWidgetService) {
			return undefined;
		}
		if (isWidgetVisible(this.chatWidgetService.lastFocusedWidget)) {
			return this.chatWidgetService.lastFocusedWidget;
		}
		for (const widget of this.chatWidgetService.getAllWidgets()) {
			if (isWidgetVisible(widget)) {
				return widget;
			}
		}
		return undefined;
	}

	private buildAttachmentEntry(payload: IAdeContextDropPayload): IChatRequestVariableEntry {
		const id = payload.id ?? `aexus.context.${payload.kind}.${Date.now()}`;
		if (payload.kind === 'file' && payload.resource) {
			return {
				kind: 'file',
				id,
				name: payload.title,
				value: payload.range
					? {
						uri: payload.resource,
						range: {
							startLineNumber: payload.range.startLineNumber,
							startColumn: payload.range.startColumn ?? 1,
							endLineNumber: payload.range.endLineNumber,
							endColumn: payload.range.endColumn ?? 1,
						},
					}
					: payload.resource,
			};
		}
		return {
			kind: 'generic',
			id,
			name: payload.title,
			fullName: payload.title,
			value: payload.value ?? payload.markdown,
		};
	}
}
