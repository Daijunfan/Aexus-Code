/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import electron, { WebContents, WebFrameMain } from 'electron';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { matchesScheme, Schemas } from '../../../base/common/network.js';
import { isMacintosh } from '../../../base/common/platform.js';
import { hasKey } from '../../../base/common/types.js';
import * as nls from '../../../nls.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { IInstantiationService } from '../../instantiation/common/instantiation.js';
import { ILifecycleMainService } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../log/common/log.js';
import { ICodeWindow } from '../../window/electron-main/window.js';
import { IWindowsMainService } from '../../windows/electron-main/windows.js';
import { FindInFrameOptions, FoundInFrameResult, IWebviewManagerService, WebviewWebContentsId, WebviewWindowId } from '../common/webviewManagerService.js';
import { WebviewProtocolProvider } from './webviewProtocolProvider.js';

const LOOPBACK_FRAME_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//;
const RECENT_INPUT_GUARD_MS = 15_000;
const DRAFT_PROBE_TIMEOUT_MS = 600;

/**
 * Pure read-only DOM probe executed inside Build webview frames
 * to detect unsent text, image, or file-attachment drafts before an automatic hot update.
 */
const UNSENT_DRAFT_PROBE_JS = `(() => {
	try {
		const strip = s => (s || '').replace(/[\\u200b-\\u200d\\ufeff\\s]+/g, '');
		const isPlaceholderNode = el => {
			if (!el || el.nodeType !== 1) return false;
			if (el.getAttribute('aria-hidden') === 'true') return true;
			if (el.hasAttribute('data-placeholder-node')) return true;
			const cls = typeof el.className === 'string' ? el.className : '';
			return /(?:^|\\s|[-_])placeholder(?:$|\\s|[-_])/i.test(cls);
		};
		const editableText = root => {
			let out = '';
			const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
			let node;
			while ((node = walker.nextNode())) {
				let skip = false;
				for (let p = node.parentElement; p && p !== root; p = p.parentElement) {
					if (isPlaceholderNode(p)) { skip = true; break; }
				}
				if (!skip) out += node.nodeValue || '';
			}
			const clean = strip(out);
			if (!clean) return '';
			const ph = strip(root.getAttribute('aria-placeholder') || root.getAttribute('data-placeholder') || '');
			return ph && clean === ph ? '' : clean;
		};
		const isComposerAttachmentImg = img => {
			const src = (img.getAttribute('src') || '').trim();
			if (/^(?:blob:|data:image\\/)/i.test(src)) {
				const w = img.naturalWidth || img.width || 0;
				const h = img.naturalHeight || img.height || 0;
				if ((w === 0 && h === 0) || w >= 16 || h >= 16) return true;
			}
			let cur = img;
			for (let d = 0; d < 4 && cur; d++, cur = cur.parentElement) {
				const cls = typeof cur.className === 'string' ? cur.className : '';
				const testId = cur.getAttribute?.('data-testid') || '';
				const aria = cur.getAttribute?.('aria-label') || '';
				if (/attach|preview|thumb|upload|staged|pending-image|image-chip|media-item/i.test(cls + ' ' + testId + ' ' + aria)) {
					return true;
				}
			}
			return false;
		};
		const editors = Array.from(document.querySelectorAll(
			'textarea:not([disabled]):not([readonly]), [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]:not([aria-readonly="true"])'
		)).filter(el => !el.closest('[inert], [hidden]'));
		const topEditors = editors.filter(el => !editors.some(other => other !== el && other.contains(el)));
		for (const ed of topEditors) {
			if (ed.tagName === 'TEXTAREA') {
				if (strip(ed.value).length > 0) return true;
			} else {
				if (editableText(ed).length > 0) return true;
				if (ed.querySelector('img, [data-lexical-decorator], [data-attachment], [data-mention]')) return true;
			}
			let box = ed.parentElement;
			for (let depth = 0; depth < 5 && box && box !== document.body && box !== document.documentElement; depth++, box = box.parentElement) {
				const tag = box.tagName;
				const role = box.getAttribute('role') || '';
				if (tag === 'MAIN' || role === 'log' || role === 'feed') break;
				const rect = box.getBoundingClientRect();
				if (rect.height > 460) break;
				if (rect.height === 0 && (box.textContent || '').length > 4000) break;
				const fileInputs = box.querySelectorAll('input[type="file"]');
				for (const fi of fileInputs) {
					if (fi.files && fi.files.length > 0) return true;
				}
				const imgs = box.querySelectorAll('img');
				for (const img of imgs) {
					if (isComposerAttachmentImg(img)) return true;
				}
				if (box.querySelector('[data-attachment], [data-testid*="attachment" i]')) return true;
				if (tag === 'FORM') break;
			}
		}
		return false;
	} catch {
		return false;
	}
})()`;

type WebContentsWithFocusedFrame = WebContents & { readonly focusedFrame?: WebFrameMain | null };

export class WebviewMainService extends Disposable implements IWebviewManagerService {

	declare readonly _serviceBrand: undefined;

	private readonly _onFoundInFrame = this._register(new Emitter<FoundInFrameResult>());
	public readonly onFoundInFrame = this._onFoundInFrame.event;
	private readonly _shortcutGuards = new Map<WebContents, () => void>();
	private readonly _lastInputAt = new Map<number, number>();
	private _confirmingQuit = false;

	constructor(
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IWindowsMainService private readonly windowsMainService: IWindowsMainService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this._register(instantiationService.createInstance(WebviewProtocolProvider));
		const trackWindow = (codeWindow: ICodeWindow) => {
			const win = codeWindow.win;
			if (!win || win.isDestroyed()) {
				return;
			}
			const onInput = (_event: electron.Event, input: electron.Input) => {
				if (input.type === 'keyDown' && win.webContents.isFocused()) {
					this._lastInputAt.set(codeWindow.id, Date.now());
				}
			};
			win.webContents.on('before-input-event', onInput);
			win.once('closed', () => {
				this._lastInputAt.delete(codeWindow.id);
				if (!win.isDestroyed()) {
					win.webContents.removeListener('before-input-event', onInput);
				}
			});
		};
		for (const w of windowsMainService.getWindows()) {
			trackWindow(w);
		}
		this._register(windowsMainService.onDidOpenWindow(trackWindow));
	}

	override dispose(): void {
		for (const cleanup of this._shortcutGuards.values()) {
			cleanup();
		}
		this._shortcutGuards.clear();
		super.dispose();
	}

	public async setIgnoreMenuShortcuts(id: WebviewWebContentsId | WebviewWindowId, enabled: boolean): Promise<void> {
		const contents = this.getWebContents(id);
		if (!contents) {
			throw new Error(hasKey(id, { windowId: true }) ? `Invalid windowId: ${id.windowId}` : `Invalid webContentsId: ${id.webContentsId}`);
		}
		if (!contents.isDestroyed()) {
			contents.setIgnoreMenuShortcuts(enabled);
			if (isMacintosh) {
				this.syncMacShortcutGuard(id, contents, enabled);
			}
		}
	}

	private resolveCodeWindow(id: WebviewWebContentsId | WebviewWindowId, contents: WebContents): ICodeWindow | undefined {
		if (hasKey(id, { windowId: true })) {
			return this.windowsMainService.getWindowById(id.windowId);
		}
		const browserWindow = electron.BrowserWindow.fromWebContents(contents);
		return browserWindow ? this.windowsMainService.getWindowById(browserWindow.id) : undefined;
	}

	private syncMacShortcutGuard(id: WebviewWebContentsId | WebviewWindowId, contents: WebContents, enabled: boolean): void {
		const existing = this._shortcutGuards.get(contents);
		if (!enabled) {
			existing?.();
			return;
		}
		if (existing || typeof contents.on !== 'function') {
			return;
		}
		const onBeforeInput = (event: electron.Event, input: electron.Input) => {
			if (input.type !== 'keyDown' || input.isAutoRepeat) {
				return;
			}
			const key = input.key.toLowerCase();
			// Never allow a focused webview (especially a cross-origin nested iframe whose
			// keydown cannot bubble to VS Code's webview relay) to swallow macOS Command+Q.
			if (input.meta && !input.control && !input.alt && !input.shift && key === 'q') {
				event.preventDefault();
				void this.triggerMacQuitShortcut(id, contents);
				return;
			}
			// Forward core workbench shortcuts when focus is trapped inside a nested cross-origin
			// loopback iframe, while keeping text-editing keys
			// (Cmd+C/V/X/A/Z/F/S) native inside the iframe.
			const focusedUrl = (contents as WebContentsWithFocusedFrame).focusedFrame?.url ?? '';
			if (!LOOPBACK_FRAME_URL_RE.test(focusedUrl)) {
				return;
			}
			const codeWindow = this.resolveCodeWindow(id, contents);
			const runAction = (actionId: string) => {
				event.preventDefault();
				codeWindow?.sendWhenReady('vscode:runAction', CancellationToken.None, { id: actionId, from: 'menu' });
			};
			if (input.meta && !input.control && !input.alt && !input.shift) {
				switch (key) {
					case 'h': event.preventDefault(); electron.app.hide(); return;
					case 'm': event.preventDefault(); codeWindow?.win?.minimize(); return;
					case 'w': runAction('workbench.action.closeActiveEditor'); return;
					case 'n': runAction('workbench.action.newWindow'); return;
					case 'r': runAction('workbench.action.reloadWindow'); return;
					case 'p': runAction('workbench.action.quickOpen'); return;
					case 'b': runAction('workbench.action.toggleSidebarVisibility'); return;
					case 'j': runAction('workbench.action.togglePanel'); return;
					case ',': runAction('workbench.action.openSettings'); return;
				}
			} else if (input.meta && !input.control && !input.alt && input.shift) {
				switch (key) {
					case 'p': runAction('workbench.action.showCommands'); return;
					case 'w': runAction('workbench.action.closeWindow'); return;
				}
			} else if (input.meta && !input.control && input.alt && !input.shift && key === 'b') {
				runAction('workbench.action.toggleAuxiliaryBar');
			} else if (!input.meta && input.control && !input.alt && !input.shift && input.code === 'Backquote') {
				runAction('workbench.action.terminal.toggleTerminal');
			}
		};
		const cleanup = () => {
			if (this._shortcutGuards.delete(contents) && !contents.isDestroyed()) {
				contents.removeListener('before-input-event', onBeforeInput);
				contents.removeListener('destroyed', cleanup);
			}
		};
		contents.on('before-input-event', onBeforeInput);
		contents.once('destroyed', cleanup);
		this._shortcutGuards.set(contents, cleanup);
	}

	private async triggerMacQuitShortcut(id: WebviewWebContentsId | WebviewWindowId, contents: WebContents): Promise<void> {
		if (this._confirmingQuit) {
			return;
		}
		const [lifecycleMainService, configurationService] = this.instantiationService.invokeFunction(accessor => {
			let lifecycle: ILifecycleMainService | undefined;
			let configuration: IConfigurationService | undefined;
			try { lifecycle = accessor.get(ILifecycleMainService); } catch { lifecycle = undefined; }
			try { configuration = accessor.get(IConfigurationService); } catch { configuration = undefined; }
			return [lifecycle, configuration] as const;
		});
		const confirmBeforeClose = configurationService?.getValue<'always' | 'never' | 'keyboardOnly'>('window.confirmBeforeClose');
		if (this.windowsMainService.getWindowCount() > 0 && (confirmBeforeClose === 'always' || confirmBeforeClose === 'keyboardOnly')) {
			this._confirmingQuit = true;
			try {
				const win = !contents.isDestroyed() ? (this.resolveCodeWindow(id, contents)?.win ?? electron.BrowserWindow.fromWebContents(contents) ?? undefined) : undefined;
				const options: electron.MessageBoxOptions = {
					type: 'question',
					buttons: [
						nls.localize({ key: 'quit', comment: ['&& denotes a mnemonic'] }, "&&Quit"),
						nls.localize('cancel', "Cancel"),
					],
					message: nls.localize('quitMessageMac', "Are you sure you want to quit?"),
				};
				const { response } = win ? await electron.dialog.showMessageBox(win, options) : await electron.dialog.showMessageBox(options);
				if (response !== 0) {
					return;
				}
			} finally {
				this._confirmingQuit = false;
			}
		}
		const lastActiveWindow = this.windowsMainService.getLastActiveWindow();
		if (lastActiveWindow?.isExtensionDevelopmentHost && this.windowsMainService.getWindowCount() > 1 && lastActiveWindow.win) {
			lastActiveWindow.win.close();
			return;
		}
		if (lifecycleMainService) {
			await lifecycleMainService.quit();
		} else {
			electron.app.quit();
		}
	}

	private getWebContents(id: WebviewWebContentsId | WebviewWindowId): WebContents | undefined {
		if (hasKey(id, { windowId: true })) {
			const window = this.windowsMainService.getWindowById(id.windowId)?.win;
			return window && !window.isDestroyed() ? window.webContents : undefined;
		}

		return electron.webContents.fromId(id.webContentsId);
	}

	public async findInFrame(id: WebviewWebContentsId | WebviewWindowId, frameName: string, text: string, options: { findNext?: boolean; forward?: boolean }): Promise<void> {
		const initialFrame = this.getFrameByName(id, frameName);
		if (!initialFrame) {
			return;
		}

		type WebFrameMainWithFindSupport = WebFrameMain & {
			findInFrame?(text: string, findOptions: FindInFrameOptions): void;
			on(event: 'found-in-frame', listener: Function): WebFrameMain;
			removeListener(event: 'found-in-frame', listener: Function): WebFrameMain;
		};
		const frame = initialFrame as unknown as WebFrameMainWithFindSupport;
		if (typeof frame.findInFrame === 'function') {
			frame.findInFrame(text, {
				findNext: options.findNext,
				forward: options.forward,
			});
			const foundInFrameHandler = (_: unknown, result: FoundInFrameResult) => {
				if (result.finalUpdate) {
					this._onFoundInFrame.fire(result);
					frame.removeListener('found-in-frame', foundInFrameHandler);
				}
			};
			frame.on('found-in-frame', foundInFrameHandler);
		}
	}

	public async stopFindInFrame(id: WebviewWebContentsId | WebviewWindowId, frameName: string, options: { keepSelection?: boolean }): Promise<void> {
		const initialFrame = this.getFrameByName(id, frameName);
		if (!initialFrame) {
			return;
		}

		type WebFrameMainWithFindSupport = WebFrameMain & {
			stopFindInFrame?(stopOption: 'keepSelection' | 'clearSelection'): void;
		};

		const frame = initialFrame as unknown as WebFrameMainWithFindSupport;
		if (typeof frame.stopFindInFrame === 'function') {
			frame.stopFindInFrame(options.keepSelection ? 'keepSelection' : 'clearSelection');
		}
	}

	private getFrameByName(id: WebviewWebContentsId | WebviewWindowId, frameName: string): WebFrameMain | undefined {
		const contents = this.getWebContents(id);
		if (!contents || contents.isDestroyed()) {
			this.logService.trace('[WebviewMainService] Skipping find request for unavailable web contents', id);
			return undefined;
		}

		const mainFrame = contents.mainFrame;
		if (!mainFrame || mainFrame.isDestroyed()) {
			this.logService.trace('[WebviewMainService] Skipping find request for an unavailable main frame', id);
			return undefined;
		}

		// Electron can fail to convert the entire subtree while a descendant is pending deletion.
		const framesInSubtree = mainFrame.framesInSubtree;
		if (!framesInSubtree) {
			this.logService.warn('[WebviewMainService] Frame subtree unavailable for find request', id);
			return undefined;
		}

		const frame = framesInSubtree.find(frame => {
			return !frame.isDestroyed() && !frame.detached && frame.name === frameName;
		});
		if (!frame) {
			this.logService.trace('[WebviewMainService] Skipping find request for a missing frame', id, frameName);
		}
		return frame;
	}

	public async hasUnsentDraft(id: WebviewWindowId): Promise<boolean> {
		const lastInput = this._lastInputAt.get(id.windowId);
		if (lastInput && Date.now() - lastInput < RECENT_INPUT_GUARD_MS) {
			return true;
		}
		const codeWindow = this.windowsMainService.getWindowById(id.windowId);
		const win = codeWindow?.win;
		if (!win || win.isDestroyed()) {
			return false;
		}
		const frames: WebFrameMain[] = [];
		const collectSubframes = (contents: WebContents) => {
			if (contents.isDestroyed()) {
				return;
			}
			const mainFrame = contents.mainFrame;
			if (!mainFrame || mainFrame.isDestroyed() || mainFrame.detached) {
				return;
			}
			// A separate WebContentsView owns its entire subtree, including embedded frames.
			if (contents !== win.webContents && !matchesScheme(mainFrame.url, Schemas.vscodeWebview)) {
				return;
			}
			for (const frame of mainFrame.framesInSubtree ?? []) {
				if (!frame.isDestroyed() && !frame.detached && matchesScheme(frame.url, Schemas.vscodeWebview)) {
					frames.push(frame);
				}
			}
		};
		collectSubframes(win.webContents);
		const contentView = (win as unknown as { contentView?: { children?: readonly { webContents?: WebContents }[] } }).contentView;
		for (const child of contentView?.children ?? []) {
			if (child?.webContents && child.webContents !== win.webContents) {
				collectSubframes(child.webContents);
			}
		}
		if (!frames.length) {
			return false;
		}
		const results = await Promise.all(frames.map(async frame => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const probe = frame.executeJavaScript(UNSENT_DRAFT_PROBE_JS, false);
				const timeout = new Promise<boolean>(resolve => {
					timer = setTimeout(() => resolve(false), DRAFT_PROBE_TIMEOUT_MS);
				});
				return Boolean(await Promise.race([probe, timeout]));
			} catch {
				return false;
			} finally {
				if (timer !== undefined) {
					clearTimeout(timer);
				}
			}
		}));
		return results.some(Boolean);
	}
}
