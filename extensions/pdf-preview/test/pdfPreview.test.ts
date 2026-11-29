/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Module = require('node:module');

interface MockUri {
	scheme: string;
	authority: string;
	path: string;
	toString(): string;
}

function makeUri(scheme: string, authority: string, uriPath: string): MockUri {
	return {
		scheme,
		authority,
		path: uriPath,
		toString() {
			return `${scheme}://${authority}${uriPath}`;
		},
	};
}

class MockEventEmitter<T> {
	private listeners = new Set<(e: T) => void>();
	public readonly event = (listener: (e: T) => void) => {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	};
	public fire(data: T): void {
		for (const listener of [...this.listeners]) {
			listener(data);
		}
	}
	public dispose(): void {
		this.listeners.clear();
	}
}

class MockRelativePattern {
	public readonly baseUri: MockUri;
	public readonly pattern: string;
	constructor(baseUri: MockUri, pattern: string) {
		this.baseUri = baseUri;
		this.pattern = pattern;
	}
}

interface MockWatcher {
	pattern: MockRelativePattern;
	disposed: boolean;
	changeEmitter: MockEventEmitter<MockUri>;
	createEmitter: MockEventEmitter<MockUri>;
	onDidChange: MockEventEmitter<MockUri>['event'];
	onDidCreate: MockEventEmitter<MockUri>['event'];
	dispose: () => void;
}

function createMockVscode() {
	const files = new Map<string, Uint8Array>();
	const readCalls: MockUri[] = [];
	const watchers: MockWatcher[] = [];
	const configValues = new Map<string, unknown>();

	const mockVscode = {
		EventEmitter: MockEventEmitter,
		RelativePattern: MockRelativePattern,
		Uri: {
			joinPath(base: MockUri, ...segments: string[]): MockUri {
				const joined = path.posix.join(base.path, ...segments);
				return makeUri(base.scheme, base.authority, joined);
			},
		},
		workspace: {
			fs: {
				async readFile(uri: MockUri): Promise<Uint8Array> {
					readCalls.push(uri);
					const data = files.get(uri.toString());
					if (!data) {
						throw new Error(`FileNotFound: ${uri.toString()}`);
					}
					return data;
				},
			},
			createFileSystemWatcher(pattern: MockRelativePattern): MockWatcher {
				const changeEmitter = new MockEventEmitter<MockUri>();
				const createEmitter = new MockEventEmitter<MockUri>();
				const watcher: MockWatcher = {
					pattern,
					disposed: false,
					changeEmitter,
					createEmitter,
					onDidChange: changeEmitter.event,
					onDidCreate: createEmitter.event,
					dispose() {
						this.disposed = true;
						changeEmitter.dispose();
						createEmitter.dispose();
					},
				};
				watchers.push(watcher);
				return watcher;
			},
			getConfiguration(_section?: string) {
				return {
					get<T>(key: string, defaultValue: T): T {
						return configValues.has(key) ? (configValues.get(key) as T) : defaultValue;
					},
				};
			},
		},
	};

	return { mockVscode, files, readCalls, watchers, configValues };
}

function createMockWebviewPanel() {
	const postedMessages: any[] = [];
	const receiveEmitter = new MockEventEmitter<any>();
	const disposeEmitter = new MockEventEmitter<void>();

	const panel = {
		active: true,
		webview: {
			cspSource: 'vscode-webview://test-csp',
			options: {} as Record<string, unknown>,
			html: '',
			asWebviewUri(uri: MockUri) {
				return makeUri('vscode-webview-resource', 'media', uri.path);
			},
			async postMessage(message: any) {
				postedMessages.push(message);
				return true;
			},
			onDidReceiveMessage: receiveEmitter.event,
		},
		onDidDispose: disposeEmitter.event,
	};

	return {
		panel,
		postedMessages,
		simulateWebviewMessage(msg: any) {
			receiveEmitter.fire(msg);
		},
		simulateDispose() {
			disposeEmitter.fire();
		},
	};
}

const SAMPLE_PDF_V1 = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] >>\nendobj\n%%EOF\n', 'latin1');
const SAMPLE_PDF_V2 = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n%%EOF\n', 'latin1');

describe('PdfPreviewProvider', () => {
	let originalLoad: any;
	let mockEnv: ReturnType<typeof createMockVscode>;
	let providerModule: any;

	beforeEach(() => {
		mockEnv = createMockVscode();
		originalLoad = Module._load;
		Module._load = function (request: string, parent: any, isMain: boolean) {
			if (request === 'vscode') {
				return mockEnv.mockVscode;
			}
			return originalLoad.call(this, request, parent, isMain);
		};
		const compiledPath = path.resolve(import.meta.dirname, '../out/pdfPreviewProvider.js');
		delete require.cache[compiledPath];
		providerModule = require(compiledPath);
	});

	afterEach(() => {
		Module._load = originalLoad;
	});

	it('reads PDF bytes via vscode.workspace.fs.readFile for both local file:// and remote aexus-ssh:// URIs', async () => {
		const { PdfPreviewProvider } = providerModule;
		const extUri = makeUri('file', '', '/ext/pdf-preview');
		const provider = new PdfPreviewProvider(extUri);

		const localUri = makeUri('file', '', '/workspace/paper.pdf');
		const remoteUri = makeUri('aexus-ssh', 'gpu-box', '/home/user/thesis/main.pdf');
		mockEnv.files.set(localUri.toString(), SAMPLE_PDF_V1);
		mockEnv.files.set(remoteUri.toString(), SAMPLE_PDF_V2);

		// 1. Local file://
		const localDoc = await provider.openCustomDocument(localUri, {}, {});
		const localMock = createMockWebviewPanel();
		await provider.resolveCustomEditor(localDoc, localMock.panel, {});
		localMock.simulateWebviewMessage({ type: 'ready' });
		await new Promise((r) => setTimeout(r, 15));

		assert.equal(mockEnv.readCalls.length, 1);
		assert.equal(mockEnv.readCalls[0].scheme, 'file');
		assert.equal(localMock.postedMessages.length, 1);
		assert.equal(localMock.postedMessages[0].type, 'loadPdf');
		assert.equal(localMock.postedMessages[0].fileName, 'paper.pdf');
		assert.equal(localMock.postedMessages[0].dataBase64, SAMPLE_PDF_V1.toString('base64'));
		assert.equal(localMock.postedMessages[0].version, 1);

		// 2. Remote aexus-ssh://
		const remoteDoc = await provider.openCustomDocument(remoteUri, {}, {});
		const remoteMock = createMockWebviewPanel();
		await provider.resolveCustomEditor(remoteDoc, remoteMock.panel, {});
		remoteMock.simulateWebviewMessage({ type: 'ready' });
		await new Promise((r) => setTimeout(r, 15));

		assert.equal(mockEnv.readCalls.length, 2);
		assert.equal(mockEnv.readCalls[1].scheme, 'aexus-ssh');
		assert.equal(mockEnv.readCalls[1].authority, 'gpu-box');
		assert.equal(remoteMock.postedMessages.length, 1);
		assert.equal(remoteMock.postedMessages[0].type, 'loadPdf');
		assert.equal(remoteMock.postedMessages[0].fileName, 'main.pdf');
		assert.equal(remoteMock.postedMessages[0].dataBase64, SAMPLE_PDF_V2.toString('base64'));

		localMock.simulateDispose();
		remoteMock.simulateDispose();
		provider.dispose();
	});

	it('debounces rapid file changes by 250ms and preserves exact page, scroll offset, and zoom across hot-reload', async () => {
		const { PdfPreviewProvider, DEFAULT_RELOAD_DEBOUNCE_MS } = providerModule;
		assert.equal(DEFAULT_RELOAD_DEBOUNCE_MS, 250);

		const extUri = makeUri('file', '', '/ext/pdf-preview');
		const provider = new PdfPreviewProvider(extUri);
		const uri = makeUri('aexus-ssh', 'bupt208', '/work/latex/paper.pdf');
		mockEnv.files.set(uri.toString(), SAMPLE_PDF_V1);

		const doc = await provider.openCustomDocument(uri, {}, {});
		const webviewMock = createMockWebviewPanel();
		await provider.resolveCustomEditor(doc, webviewMock.panel, {});
		webviewMock.simulateWebviewMessage({ type: 'ready' });
		await new Promise((r) => setTimeout(r, 15));

		assert.equal(mockEnv.readCalls.length, 1);
		assert.equal(mockEnv.watchers.length, 1);
		const watcher = mockEnv.watchers[0];

		// User navigates to page 4, scrolls, zooms to 145%, enables invert mode
		webviewMock.simulateWebviewMessage({
			type: 'stateChanged',
			state: {
				page: 4,
				scrollTop: 1280,
				scrollLeft: 42,
				zoom: 1.45,
				fitWidth: false,
				invertMode: true,
			},
		});

		// Simulate LaTeX compiler writing 5 rapid events within ~100ms
		mockEnv.files.set(uri.toString(), SAMPLE_PDF_V2);
		for (let i = 0; i < 5; i++) {
			watcher.changeEmitter.fire(uri);
			await new Promise((r) => setTimeout(r, 20));
		}

		// Before 250ms elapses since last event, no hot-reload read should have occurred yet
		assert.equal(mockEnv.readCalls.length, 1);

		// Wait past the 250ms debounce window
		await new Promise((r) => setTimeout(r, 290));

		// Exactly ONE hot-reload read should have happened
		assert.equal(mockEnv.readCalls.length, 2);

		const loadMessages = webviewMock.postedMessages.filter((m) => m.type === 'loadPdf');
		assert.equal(loadMessages.length, 2);
		const reloaded = loadMessages[1];
		assert.equal(reloaded.preserveState, true);
		assert.equal(reloaded.version, 2);
		assert.equal(reloaded.dataBase64, SAMPLE_PDF_V2.toString('base64'));
		assert.deepEqual(reloaded.state, {
			page: 4,
			scrollTop: 1280,
			scrollLeft: 42,
			zoom: 1.45,
			fitWidth: false,
			invertMode: true,
		});

		// Transient 0-byte mid-write during hot-reload should be ignored without clobbering view
		mockEnv.files.set(uri.toString(), new Uint8Array(0));
		watcher.createEmitter.fire(uri);
		await new Promise((r) => setTimeout(r, 290));
		const errorMessages = webviewMock.postedMessages.filter((m) => m.type === 'loadError');
		assert.equal(errorMessages.length, 0);

		// Dispose panel and confirm watcher is disposed & pending debounce is cancelled
		watcher.changeEmitter.fire(uri);
		webviewMock.simulateDispose();
		assert.equal(watcher.disposed, true);
		const readsAtDispose = mockEnv.readCalls.length;
		await new Promise((r) => setTimeout(r, 290));
		assert.equal(mockEnv.readCalls.length, readsAtDispose);

		provider.dispose();
	});

	it('generates sandboxed Webview HTML with strict CSP nonce and toolbar controls', async () => {
		const { PdfPreviewProvider, hasPdfHeader, normalizeViewerState } = providerModule;

		assert.equal(hasPdfHeader(SAMPLE_PDF_V1), true);
		assert.equal(hasPdfHeader(new Uint8Array(0)), false);
		assert.equal(hasPdfHeader(Buffer.from('not a pdf', 'utf8')), false);

		const normalized = normalizeViewerState({ page: -3, zoom: 99, scrollTop: -10, invertMode: true });
		assert.equal(normalized.page, 1);
		assert.equal(normalized.zoom, 1);
		assert.equal(normalized.scrollTop, 0);
		assert.equal(normalized.invertMode, true);

		const extUri = makeUri('file', '', '/ext/pdf-preview');
		const provider = new PdfPreviewProvider(extUri);
		const uri = makeUri('file', '', '/docs/slides.pdf');
		const doc = await provider.openCustomDocument(uri, {}, {});
		const webviewMock = createMockWebviewPanel();
		await provider.resolveCustomEditor(doc, webviewMock.panel, {});

		const html: string = webviewMock.panel.webview.html;
		assert.match(html, /Content-Security-Policy/);
		assert.match(html, /script-src 'nonce-[0-9a-f]{32}'/);
		assert.match(html, /viewer\.js/);
		assert.match(html, /viewer\.css/);
		assert.match(html, /id="btn-prev"/);
		assert.match(html, /id="btn-next"/);
		assert.match(html, /id="page-input"/);
		assert.match(html, /id="btn-zoom-in"/);
		assert.match(html, /id="btn-zoom-out"/);
		assert.match(html, /id="btn-fit-width"/);
		assert.match(html, /id="btn-invert"/);

		webviewMock.simulateDispose();
		provider.dispose();
	});
});
