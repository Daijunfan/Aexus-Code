/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';

export const DEFAULT_RELOAD_DEBOUNCE_MS = 250;
const PDF_HEADER_MAGIC = '%PDF-';

export interface PdfViewerState {
	readonly page: number;
	readonly scrollTop: number;
	readonly scrollLeft: number;
	readonly zoom: number;
	readonly fitWidth: boolean;
	readonly invertMode: boolean;
}

export const DEFAULT_VIEWER_STATE: PdfViewerState = {
	page: 1,
	scrollTop: 0,
	scrollLeft: 0,
	zoom: 1,
	fitWidth: true,
	invertMode: false,
};

export interface WebviewToHostMessage {
	readonly type: 'ready' | 'stateChanged' | 'requestReload' | 'renderError';
	readonly state?: Partial<PdfViewerState>;
	readonly message?: string;
}

export interface HostToWebviewMessage {
	readonly type: 'loadPdf' | 'reloadPending' | 'loadError';
	readonly dataBase64?: string;
	readonly fileName?: string;
	readonly uri?: string;
	readonly byteLength?: number;
	readonly version?: number;
	readonly preserveState?: boolean;
	readonly state?: PdfViewerState;
	readonly message?: string;
}

export class PdfDocument implements vscode.CustomDocument {
	private readonly _onDidDispose = new vscode.EventEmitter<void>();
	public readonly onDidDispose = this._onDidDispose.event;

	constructor(public readonly uri: vscode.Uri) { }

	public dispose(): void {
		this._onDidDispose.fire();
		this._onDidDispose.dispose();
	}
}

export function normalizeViewerState(
	partial: Partial<PdfViewerState> | undefined,
	fallback: PdfViewerState = DEFAULT_VIEWER_STATE
): PdfViewerState {
	const page = typeof partial?.page === 'number' && Number.isFinite(partial.page) && partial.page >= 1
		? Math.floor(partial.page)
		: fallback.page;
	const scrollTop = typeof partial?.scrollTop === 'number' && Number.isFinite(partial.scrollTop) && partial.scrollTop >= 0
		? partial.scrollTop
		: fallback.scrollTop;
	const scrollLeft = typeof partial?.scrollLeft === 'number' && Number.isFinite(partial.scrollLeft) && partial.scrollLeft >= 0
		? partial.scrollLeft
		: fallback.scrollLeft;
	const zoom = typeof partial?.zoom === 'number' && Number.isFinite(partial.zoom) && partial.zoom >= 0.25 && partial.zoom <= 5
		? partial.zoom
		: fallback.zoom;
	const fitWidth = typeof partial?.fitWidth === 'boolean' ? partial.fitWidth : fallback.fitWidth;
	const invertMode = typeof partial?.invertMode === 'boolean' ? partial.invertMode : fallback.invertMode;

	return { page, scrollTop, scrollLeft, zoom, fitWidth, invertMode };
}

export function hasPdfHeader(bytes: Uint8Array): boolean {
	if (bytes.byteLength < PDF_HEADER_MAGIC.length) {
		return false;
	}
	// PDF spec allows %PDF- within the first 1024 bytes
	const limit = Math.min(bytes.byteLength, 1024);
	const headerText = Buffer.from(bytes.buffer, bytes.byteOffset, limit).toString('latin1');
	return headerText.includes(PDF_HEADER_MAGIC);
}

export class DebouncedCallback implements vscode.Disposable {
	private _timer: ReturnType<typeof setTimeout> | undefined;
	private _disposed = false;

	constructor(
		private readonly _callback: () => void,
		private readonly _delayMs: number = DEFAULT_RELOAD_DEBOUNCE_MS
	) { }

	public trigger(): void {
		if (this._disposed) {
			return;
		}
		if (this._timer !== undefined) {
			clearTimeout(this._timer);
		}
		this._timer = setTimeout(() => {
			this._timer = undefined;
			if (!this._disposed) {
				this._callback();
			}
		}, this._delayMs);
	}

	public cancel(): void {
		if (this._timer !== undefined) {
			clearTimeout(this._timer);
			this._timer = undefined;
		}
	}

	public get isPending(): boolean {
		return this._timer !== undefined;
	}

	public dispose(): void {
		this._disposed = true;
		this.cancel();
	}
}

interface ActivePanelEntry {
	readonly uri: vscode.Uri;
	readonly panel: vscode.WebviewPanel;
	state: PdfViewerState;
	version: number;
	ready: boolean;
	reload: (preserveState: boolean) => Promise<void>;
}

export class PdfPreviewProvider implements vscode.CustomReadonlyEditorProvider<PdfDocument>, vscode.Disposable {
	public static readonly viewType = 'aexus.pdfPreview';

	private readonly _panels = new Set<ActivePanelEntry>();
	private readonly _stateByUri = new Map<string, PdfViewerState>();

	constructor(private readonly _extensionUri: vscode.Uri) { }

	public dispose(): void {
		this._panels.clear();
		this._stateByUri.clear();
	}

	public async openCustomDocument(
		uri: vscode.Uri,
		_openContext: vscode.CustomDocumentOpenContext,
		_token: vscode.CancellationToken
	): Promise<PdfDocument> {
		return new PdfDocument(uri);
	}

	public async resolveCustomEditor(
		document: PdfDocument,
		webviewPanel: vscode.WebviewPanel,
		_token: vscode.CancellationToken
	): Promise<void> {
		const mediaRoot = vscode.Uri.joinPath(this._extensionUri, 'media');
		webviewPanel.webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaRoot],
		};

		const initialState = this._getInitialState(document.uri);
		const entry: ActivePanelEntry = {
			uri: document.uri,
			panel: webviewPanel,
			state: initialState,
			version: 0,
			ready: false,
			reload: async (preserveState: boolean) => {
				await this._loadAndPostPdf(entry, preserveState);
			},
		};
		this._panels.add(entry);

		const disposables: vscode.Disposable[] = [];

		// Watch the document URI for LaTeX / build hot-reload with debounce
		const debounceMs = this._getDebounceMs();
		const debouncedReload = new DebouncedCallback(() => {
			void entry.reload(true);
		}, debounceMs);
		disposables.push(debouncedReload);

		const watcher = this._createDocumentWatcher(document.uri);
		const onFileEvent = (changedUri: vscode.Uri) => {
			if (!this._isSameResource(changedUri, document.uri)) {
				return;
			}
			if (entry.ready) {
				void webviewPanel.webview.postMessage({
					type: 'reloadPending',
				} satisfies HostToWebviewMessage);
			}
			debouncedReload.trigger();
		};
		disposables.push(
			watcher,
			watcher.onDidChange(onFileEvent),
			watcher.onDidCreate(onFileEvent)
		);

		disposables.push(
			webviewPanel.webview.onDidReceiveMessage((msg: WebviewToHostMessage) => {
				if (!msg || typeof msg.type !== 'string') {
					return;
				}
				switch (msg.type) {
					case 'ready':
						entry.ready = true;
						void entry.reload(false);
						break;
					case 'stateChanged':
						entry.state = normalizeViewerState(msg.state, entry.state);
						this._stateByUri.set(document.uri.toString(), entry.state);
						break;
					case 'requestReload':
						void entry.reload(true);
						break;
					case 'renderError':
						break;
				}
			})
		);

		webviewPanel.onDidDispose(() => {
			this._panels.delete(entry);
			for (const d of disposables) {
				d.dispose();
			}
		});

		webviewPanel.webview.html = this._buildWebviewHtml(webviewPanel.webview, document.uri, initialState);
	}

	public async reloadActivePanels(): Promise<void> {
		const reloads: Promise<void>[] = [];
		for (const entry of this._panels) {
			if (entry.panel.active) {
				reloads.push(entry.reload(true));
			}
		}
		if (reloads.length === 0) {
			for (const entry of this._panels) {
				reloads.push(entry.reload(true));
			}
		}
		await Promise.all(reloads);
	}

	public getSavedState(uri: vscode.Uri): PdfViewerState | undefined {
		return this._stateByUri.get(uri.toString());
	}

	private async _loadAndPostPdf(entry: ActivePanelEntry, preserveState: boolean): Promise<void> {
		let bytes: Uint8Array;
		try {
			bytes = await vscode.workspace.fs.readFile(entry.uri);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			await entry.panel.webview.postMessage({
				type: 'loadError',
				message: `Failed to read PDF: ${message}`,
			} satisfies HostToWebviewMessage);
			return;
		}

		// During LaTeX recompilation, the file may briefly be 0 bytes or incomplete.
		// On hot-reload, ignore transient empty/non-PDF writes so we keep the last good view.
		if (bytes.byteLength === 0 || !hasPdfHeader(bytes)) {
			if (preserveState && entry.version > 0) {
				return;
			}
			await entry.panel.webview.postMessage({
				type: 'loadError',
				message: bytes.byteLength === 0
					? 'PDF file is empty (waiting for build output).'
					: 'File does not contain a valid PDF header (%PDF-).',
			} satisfies HostToWebviewMessage);
			return;
		}

		entry.version += 1;
		const dataBase64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
		const fileName = path.posix.basename(entry.uri.path || 'document.pdf');
		const stateToApply = preserveState
			? entry.state
			: (this._stateByUri.get(entry.uri.toString()) ?? entry.state);

		await entry.panel.webview.postMessage({
			type: 'loadPdf',
			dataBase64,
			fileName,
			uri: entry.uri.toString(),
			byteLength: bytes.byteLength,
			version: entry.version,
			preserveState,
			state: stateToApply,
		} satisfies HostToWebviewMessage);
	}

	private _createDocumentWatcher(uri: vscode.Uri): vscode.FileSystemWatcher {
		const fileName = path.posix.basename(uri.path);
		const parentUri = vscode.Uri.joinPath(uri, '..');
		const pattern = new vscode.RelativePattern(parentUri, fileName);
		return vscode.workspace.createFileSystemWatcher(pattern, false, false, true);
	}

	private _isSameResource(a: vscode.Uri, b: vscode.Uri): boolean {
		return a.toString() === b.toString() || (a.scheme === b.scheme && a.authority === b.authority && a.path === b.path);
	}

	private _getDebounceMs(): number {
		const config = vscode.workspace.getConfiguration('aexus.pdfPreview');
		const configured = config.get<number>('reloadDebounceMs', DEFAULT_RELOAD_DEBOUNCE_MS);
		if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 50) {
			return Math.min(configured, 5000);
		}
		return DEFAULT_RELOAD_DEBOUNCE_MS;
	}

	private _getInitialState(uri: vscode.Uri): PdfViewerState {
		const saved = this._stateByUri.get(uri.toString());
		if (saved) {
			return saved;
		}
		const config = vscode.workspace.getConfiguration('aexus.pdfPreview');
		const defaultZoom = config.get<string>('defaultZoom', 'fit-width');
		const invertInDarkMode = config.get<boolean>('invertInDarkMode', false);
		let fitWidth = true;
		let zoom = 1;
		if (defaultZoom === '100%') {
			fitWidth = false;
			zoom = 1;
		} else if (defaultZoom === '125%') {
			fitWidth = false;
			zoom = 1.25;
		} else if (defaultZoom === '150%') {
			fitWidth = false;
			zoom = 1.5;
		}
		return {
			...DEFAULT_VIEWER_STATE,
			fitWidth,
			zoom,
			invertMode: invertInDarkMode,
		};
	}

	private _buildWebviewHtml(webview: vscode.Webview, uri: vscode.Uri, initialState: PdfViewerState): string {
		const nonce = crypto.randomBytes(16).toString('hex');
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'viewer.js'));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'viewer.css'));
		const pdfjsVendorUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'vendor', 'pdf.min.js'));
		const pdfjsWorkerUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'vendor', 'pdf.worker.min.js'));
		const fileName = escapeHtml(path.posix.basename(uri.path || 'document.pdf'));

		const csp = [
			`default-src 'none'`,
			`img-src ${webview.cspSource} data: blob:`,
			`style-src ${webview.cspSource} 'unsafe-inline'`,
			`script-src 'nonce-${nonce}' ${webview.cspSource}`,
			`worker-src ${webview.cspSource} blob:`,
			`font-src ${webview.cspSource} data:`,
		].join('; ');

		const bootConfig = JSON.stringify({
			initialState,
			pdfjsVendorUri: pdfjsVendorUri.toString(),
			pdfjsWorkerUri: pdfjsWorkerUri.toString(),
		}).replace(/</g, '\\u003c');

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta http-equiv="Content-Security-Policy" content="${csp}" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<title>${fileName}</title>
	<link rel="stylesheet" href="${styleUri}" />
</head>
<body class="${initialState.invertMode ? 'pdf-invert' : ''}">
	<header id="toolbar" class="pdf-toolbar" role="toolbar" aria-label="PDF Preview Controls">
		<div class="toolbar-group">
			<button id="btn-prev" class="toolbar-btn" type="button" title="Previous Page (Left Arrow)" aria-label="Previous Page">&#8249;</button>
			<div class="page-control">
				<input id="page-input" class="page-input" type="number" min="1" value="${initialState.page}" aria-label="Current Page" />
				<span class="page-sep">/</span>
				<span id="page-count" class="page-count">-</span>
			</div>
			<button id="btn-next" class="toolbar-btn" type="button" title="Next Page (Right Arrow)" aria-label="Next Page">&#8250;</button>
		</div>

		<div class="toolbar-group">
			<button id="btn-zoom-out" class="toolbar-btn" type="button" title="Zoom Out (Cmd/Ctrl -)" aria-label="Zoom Out">&minus;</button>
			<span id="zoom-label" class="zoom-label" title="Current Zoom">${initialState.fitWidth ? 'Fit' : `${Math.round(initialState.zoom * 100)}%`}</span>
			<button id="btn-zoom-in" class="toolbar-btn" type="button" title="Zoom In (Cmd/Ctrl +)" aria-label="Zoom In">+</button>
			<button id="btn-fit-width" class="toolbar-btn toolbar-btn-text ${initialState.fitWidth ? 'active' : ''}" type="button" title="Fit to Width (Cmd/Ctrl 0)">Fit Width</button>
		</div>

		<div class="toolbar-group">
			<button id="btn-invert" class="toolbar-btn toolbar-btn-text ${initialState.invertMode ? 'active' : ''}" type="button" title="Toggle Dark / Invert Mode">Invert</button>
			<button id="btn-reload" class="toolbar-btn toolbar-btn-text" type="button" title="Reload PDF">Reload</button>
			<span id="status-badge" class="status-badge" aria-live="polite">Loading...</span>
		</div>
	</header>

	<div id="fallback-banner" class="fallback-banner hidden" role="status"></div>
	<div id="error-banner" class="error-banner hidden" role="alert"></div>

	<main id="viewer-container" class="viewer-container" tabindex="0">
		<div id="pages-container" class="pages-container"></div>
	</main>

	<script nonce="${nonce}">window.__AEXUS_PDF_BOOT__ = ${bootConfig};</script>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}
