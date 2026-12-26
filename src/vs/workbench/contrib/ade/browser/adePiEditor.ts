/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Queue, raceTimeout } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { ADE_ENGINE_EXTENSIONS } from '../../../../platform/ade/common/adeModels.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWebviewService, WebviewMessageReceivedEvent } from '../../webview/browser/webview.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { IWebviewViewService } from '../../webviewView/browser/webviewViewService.js';
import { IAdeSessionsService } from './adeSessionsService.js';
import { adeBi } from '../common/adeLocalization.js';

// Pi exposes a single sidebar connection. Use its native "open in editor"
// handshake, then leave the individual piAgent.session panels to the extension.
const requests = new Queue<WebviewInput>();
const panelIds = new WeakMap<WebviewInput, string>();

interface PiPresentation {
	activeSessionId?: string | null;
	displayedSession?: { sessionFile?: string; base?: { sessionFile?: string } };
	sidebarSessionExternalized?: boolean;
	piError?: string;
}

// The first snapshot can already contain the requested history. Deltas wrap
// the same metadata in base. For a draft, wait for a genuinely new ID.
export function piSessionMatches(state: PiPresentation, file: string | undefined, initial: string | null | undefined): boolean {
	if (!state.activeSessionId) { return false; }
	if (!file) { return initial !== undefined && state.activeSessionId !== initial; }
	const displayed = state.displayedSession;
	return (displayed?.sessionFile ?? displayed?.base?.sessionFile) === file;
}

export function openPiEditor(instantiation: IInstantiationService, file?: string, isCurrent?: () => boolean) {
	const { views, webviews, editors } = instantiation.invokeFunction(accessor => ({
		views: accessor.get(IWebviewViewService), webviews: accessor.get(IWebviewService), editors: accessor.get(IEditorService),
	}));
	return requests.queue(async () => {
		const store = new DisposableStore();
		const cancellation = new CancellationTokenSource();
		const released = store.add(new Emitter<void>());
		const messages = store.add(new Emitter<WebviewMessageReceivedEvent>());
		const viewType = 'piAgent.chat';
		// Never claim or reveal this view. Pi's newSession command would otherwise
		// move focus to a second sidebar and disconnect the first one.
		const webview = store.add(webviews.createWebviewOverlay({
			providedViewType: viewType, title: 'Pi', options: {}, contentOptions: {},
			extension: { id: new ExtensionIdentifier(ADE_ENGINE_EXTENSIONS.pi) },
		}));
		const send = (message: object) => messages.fire({ message: { ...message, bridgeVersion: '3.2' } });
		const result = new Promise<WebviewInput>((resolve, reject) => {
			let initial: string | null | undefined;
			let opening: string | undefined;
			store.add(editors.onDidActiveEditorChange(() => {
				const input = editors.activeEditor;
				if (opening && input instanceof WebviewInput && input.viewType === 'mainThreadWebview-piAgent.session') {
					panelIds.set(input, opening);
					const icon = instantiation.invokeFunction(accessor => accessor.get(IAdeSessionsService).getIcon('pi'));
					if (icon && !input.iconPath) { input.iconPath = URI.isUri(icon) ? { dark: icon, light: icon } : icon; }
					resolve(input);
				}
			}));
			Object.assign(webview, {
				onMessage: messages.event,
				postMessage: async (message: { type: string; level?: string; message?: string; presentation?: PiPresentation }) => {
					if (message.type === 'toast' && message.level === 'error') { reject(new Error(message.message)); }
					const state = message.presentation;
					if (!state || opening) { return true; }
					const id = state.activeSessionId;
					if (id && piSessionMatches(state, file, initial)) {
						if (isCurrent && !isCurrent()) { reject(new Error(adeBi('Page changed', '页面已切换'))); return true; }
						const active = editors.activeEditor;
						if (active instanceof WebviewInput && panelIds.get(active) === id) {
							resolve(active);
							return true;
						}
						opening = id;
						send(state.sidebarSessionExternalized ? { type: 'revealSessionPanel', sessionId: id }
							: { type: 'openSessionPanel', sessionId: id, draft: { revision: 0, text: '', images: [] } });
					} else if (initial === undefined) {
						initial = id ?? null;
						send(file ? { type: 'openCatalogSession', path: file } : { type: 'createSession' });
					} else if (state.piError && id !== initial) { reject(new Error(state.piError)); }
					return true;
				},
			});
			views.resolve(viewType, {
				webview, onDidChangeVisibility: Event.None, onDispose: released.event, show() {}, dispose() {},
			}, cancellation.token).then(() => send({ type: 'ready' }), reject);
		});
		try {
			const panel = await raceTimeout(result, 20000);
			if (!panel) { throw new Error(adeBi('Pi did not open the requested session.', 'Pi 未能打开所选会话。')); }
			return panel;
		} finally {
			cancellation.dispose(true);
			released.fire();
			store.dispose();
		}
	});
}
