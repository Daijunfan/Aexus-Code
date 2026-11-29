/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, clearNode, EventType } from '../../../../../base/browser/dom.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { DisposableStore, MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { joinPath } from '../../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { BrowserElementSelectionMode, IElementData } from '../../../../../platform/browserView/common/browserView.js';
import { CDPResponse } from '../../../../../platform/browserView/common/cdp/types.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { ContextKeyExpr, IContextKey, IContextKeyService, RawContextKey } from '../../../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IChatWidget, IChatWidgetService } from '../../../chat/browser/chat.js';
import { IChatRequestVariableEntry } from '../../../chat/common/attachments/chatVariableEntries.js';
import { IBrowserViewCDPService, IBrowserViewModel } from '../../common/browserView.js';
import {
	BROWSER_EDITOR_ACTIVE,
	BrowserActionCategory,
	BrowserActionGroup,
	BrowserEditor,
	BrowserEditorContribution,
	CONTEXT_BROWSER_HAS_ERROR,
	CONTEXT_BROWSER_HAS_URL,
	IContainerLayoutOverride,
} from '../browserEditor.js';

export const LIVE_INSPECT_DRAWER_WIDTH = 260;

export const CONTEXT_BROWSER_LIVE_INSPECT_OPEN = new RawContextKey<boolean>(
	'browserLiveInspectOpen',
	false,
	localize('browser.liveInspectOpen', "Whether the browser live CSS inspector drawer is open")
);

export type BrowserSourceFramework = 'react' | 'vue' | 'svelte' | 'css-sourcemap' | 'attribute';

export interface IBrowserElementSourceLocation {
	readonly framework: BrowserSourceFramework;
	readonly filePath: string;
	readonly lineNumber: number;
	readonly columnNumber?: number;
	readonly componentName?: string;
}

export interface ICssStyleDeltaEntry {
	readonly property: string;
	readonly before: string;
	readonly after: string;
}

export interface ILiveInspectBundle {
	readonly elementLabel: string;
	readonly url?: string;
	readonly sourceLocation?: IBrowserElementSourceLocation;
	readonly deltas: readonly ICssStyleDeltaEntry[];
}

export interface IRawSourceLocationPayload {
	readonly framework?: string;
	readonly fileName?: string;
	readonly file?: string;
	readonly sourceURL?: string;
	readonly lineNumber?: number;
	readonly line?: number;
	readonly columnNumber?: number;
	readonly column?: number;
	readonly char?: number;
	readonly componentName?: string;
	readonly raw?: string;
}

/**
 * Compute the layout override for {@link BrowserEditorLiveInspectContribution.beforeContainerLayout}.
 * Returns `{ padding: { right: 260 } }` when open so the native `WebContentsView`
 * physically shrinks and never occludes the 260px live CSS slider sidebar.
 */
export function computeLiveInspectLayoutPadding(isOpen: boolean): IContainerLayoutOverride | undefined {
	if (!isOpen) {
		return undefined;
	}
	return {
		padding: { right: LIVE_INSPECT_DRAWER_WIDTH },
	};
}

/**
 * Parse a raw source location payload (React Fiber `_debugSource`, Vue `__file`,
 * Svelte `__svelte_meta.loc`, CSS SourceMap, or `path:line[:col]` string) into a
 * normalized {@link IBrowserElementSourceLocation}.
 */
export function parseSourceLocation(input: IRawSourceLocationPayload | string | undefined | null): IBrowserElementSourceLocation | undefined {
	if (!input) {
		return undefined;
	}

	if (typeof input === 'string') {
		const trimmed = input.trim();
		if (!trimmed) {
			return undefined;
		}
		// Match trailing :line or :line:col while preserving schemes like file:// or aexus-ssh://host/path
		const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed);
		if (match) {
			const filePath = sanitizeSourcePath(match[1]);
			if (!filePath) {
				return undefined;
			}
			const lineNumber = Math.max(1, parseInt(match[2], 10));
			const columnNumber = match[3] ? Math.max(1, parseInt(match[3], 10)) : undefined;
			return {
				framework: 'attribute',
				filePath,
				lineNumber,
				columnNumber,
			};
		}
		const filePath = sanitizeSourcePath(trimmed);
		return filePath ? { framework: 'attribute', filePath, lineNumber: 1 } : undefined;
	}

	if (input.raw && !input.fileName && !input.file && !input.sourceURL) {
		const parsedRaw = parseSourceLocation(input.raw);
		if (!parsedRaw) {
			return undefined;
		}
		return {
			...parsedRaw,
			framework: normalizeFramework(input.framework) ?? parsedRaw.framework,
			componentName: input.componentName,
		};
	}

	const rawPath = input.fileName ?? input.file ?? input.sourceURL;
	if (!rawPath || typeof rawPath !== 'string') {
		return undefined;
	}

	const filePath = sanitizeSourcePath(rawPath);
	if (!filePath) {
		return undefined;
	}

	const rawLine = input.lineNumber ?? input.line;
	const lineNumber = typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine >= 1
		? Math.floor(rawLine)
		: 1;

	const rawColumn = input.columnNumber ?? input.column ?? input.char;
	const columnNumber = typeof rawColumn === 'number' && Number.isFinite(rawColumn) && rawColumn >= 1
		? Math.floor(rawColumn)
		: undefined;

	return {
		framework: normalizeFramework(input.framework) ?? 'attribute',
		filePath,
		lineNumber,
		columnNumber,
		componentName: typeof input.componentName === 'string' && input.componentName.trim() ? input.componentName.trim() : undefined,
	};
}

function normalizeFramework(value: string | undefined): BrowserSourceFramework | undefined {
	switch (value) {
		case 'react':
		case 'vue':
		case 'svelte':
		case 'css-sourcemap':
		case 'attribute':
			return value;
		default:
			return undefined;
	}
}

function sanitizeSourcePath(raw: string): string {
	let cleaned = raw.trim();
	if (!cleaned) {
		return '';
	}
	// Strip query/hash cache-busters (e.g. ?t=1700000000 or ?vue&type=style)
	const queryIdx = cleaned.search(/[?#]/);
	if (queryIdx !== -1 && !cleaned.startsWith('aexus-ssh://')) {
		cleaned = cleaned.slice(0, queryIdx);
	} else if (queryIdx !== -1 && cleaned.startsWith('aexus-ssh://')) {
		cleaned = cleaned.slice(0, queryIdx);
	}
	// Strip Vite /@fs/ prefix
	if (cleaned.startsWith('/@fs/')) {
		cleaned = cleaned.slice(4);
	}
	// Strip webpack:// or webpack:/// prefixes
	const webpackMatch = /^webpack(?:-internal)?:\/\/[^/]*\/(?:\.\/)?(.*)$/.exec(cleaned);
	if (webpackMatch) {
		cleaned = webpackMatch[1];
	}
	return cleaned;
}

/**
 * Resolve a parsed source file path to a VS Code {@link URI} pointing to either
 * a local file or a remote `aexus-ssh://` workspace file.
 */
export function resolveSourceLocationUri(
	sourceFile: string,
	workspaceFolders: readonly Pick<IWorkspaceFolder, 'uri'>[] = [],
): URI | undefined {
	const cleaned = sanitizeSourcePath(sourceFile);
	if (!cleaned) {
		return undefined;
	}

	// Explicit aexus-ssh:// or vscode-remote:// or file:// URI
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) {
		try {
			const parsed = URI.parse(cleaned);
			if (parsed.scheme === 'http' || parsed.scheme === 'https') {
				// Map dev-server URL pathname (e.g. http://localhost:5173/src/App.tsx) against workspace root
				const relPath = parsed.path.replace(/^\/+/, '');
				if (relPath && workspaceFolders.length > 0) {
					return joinPath(workspaceFolders[0].uri, relPath);
				}
				return undefined;
			}
			return parsed;
		} catch {
			return undefined;
		}
	}

	// Absolute POSIX path (e.g. /Users/dev/app/src/Button.tsx or /home/ubuntu/app/src/Button.tsx)
	if (cleaned.startsWith('/')) {
		// If a remote aexus-ssh:// workspace folder contains or matches this path, preserve its scheme/authority
		for (const folder of workspaceFolders) {
			if (folder.uri.scheme === 'aexus-ssh' || folder.uri.scheme === Schemas.vscodeRemote) {
				const folderPath = folder.uri.path.replace(/\/+$/, '');
				if (cleaned === folderPath || cleaned.startsWith(`${folderPath}/`)) {
					return folder.uri.with({ path: cleaned });
				}
			}
		}
		return URI.file(cleaned);
	}

	// Windows absolute path (e.g. C:\repo\src\App.tsx)
	if (/^[a-zA-Z]:[\\/]/.test(cleaned)) {
		return URI.file(cleaned);
	}

	// Relative path (e.g. src/components/Card.tsx): resolve against primary workspace folder
	// (automatically preserves `aexus-ssh://` when workspace is remote).
	if (workspaceFolders.length > 0) {
		return joinPath(workspaceFolders[0].uri, cleaned.replace(/^\.\//, ''));
	}

	return undefined;
}

export function formatLiveInspectCssDiff(deltas: readonly ICssStyleDeltaEntry[]): string {
	if (deltas.length === 0) {
		return '';
	}
	const lines: string[] = [];
	for (const delta of deltas) {
		if (delta.before) {
			lines.push(`- ${delta.property}: ${delta.before};`);
		}
		lines.push(`+ ${delta.property}: ${delta.after};`);
	}
	return lines.join('\n');
}

export function formatLiveInspectBundle(bundle: ILiveInspectBundle): string {
	const sections: string[] = [];
	sections.push(`## Design Studio Live CSS Diff — \`${bundle.elementLabel}\``);
	if (bundle.url) {
		sections.push(`- **URL**: ${bundle.url}`);
	}
	if (bundle.sourceLocation) {
		const loc = bundle.sourceLocation;
		const comp = loc.componentName ? ` (${loc.componentName})` : '';
		sections.push(`- **Source**: \`${loc.filePath}:${loc.lineNumber}\`${comp} [${loc.framework}]`);
	}
	const diff = formatLiveInspectCssDiff(bundle.deltas);
	if (diff) {
		sections.push(`### CSS Delta\n\`\`\`diff\n${diff}\n\`\`\``);
	}
	return sections.join('\n\n');
}

/**
 * JS function evaluated via CDP `Runtime.callFunctionOn` against a DOM element
 * to extract React Fiber `_debugSource`, Vue `__vueParentComponent.type.__file`,
 * Svelte `__svelte_meta.loc`, or `data-source-loc` attributes.
 */
const EXTRACT_SOURCE_LOCATION_FUNCTION = `function() {
	const el = this;
	if (!el || typeof el !== 'object') {
		return null;
	}
	// 1. React Fiber (_debugSource / _debugOwner)
	const keys = Object.keys(el);
	const fiberKey = keys.find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
	if (fiberKey) {
		let fiber = el[fiberKey];
		let hops = 0;
		while (fiber && hops < 16) {
			const src = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);
			if (src && src.fileName) {
				const compType = fiber.type || (fiber._debugOwner && fiber._debugOwner.type);
				const componentName = typeof compType === 'function'
					? (compType.displayName || compType.name || undefined)
					: (compType && typeof compType === 'object' ? (compType.displayName || (compType.render && compType.render.name)) : undefined);
				return {
					framework: 'react',
					fileName: String(src.fileName),
					lineNumber: Number(src.lineNumber) || 1,
					columnNumber: src.columnNumber ? Number(src.columnNumber) : undefined,
					componentName
				};
			}
			fiber = fiber.return;
			hops++;
		}
	}
	// 2. Vue 3 (__vueParentComponent) / Vue 2 (__vue__)
	let vueComp = el.__vueParentComponent;
	let vueHops = 0;
	while (vueComp && vueHops < 12) {
		const type = vueComp.type;
		if (type && type.__file) {
			return {
				framework: 'vue',
				fileName: String(type.__file),
				lineNumber: 1,
				componentName: type.name || type.__name || undefined
			};
		}
		vueComp = vueComp.parent;
		vueHops++;
	}
	if (el.__vue__ && el.__vue__.$options && el.__vue__.$options.__file) {
		return {
			framework: 'vue',
			fileName: String(el.__vue__.$options.__file),
			lineNumber: 1,
			componentName: el.__vue__.$options.name || undefined
		};
	}
	// 3. Svelte (__svelte_meta.loc)
	if (el.__svelte_meta && el.__svelte_meta.loc && el.__svelte_meta.loc.file) {
		const loc = el.__svelte_meta.loc;
		return {
			framework: 'svelte',
			file: String(loc.file),
			line: (typeof loc.line === 'number' ? loc.line + 1 : 1),
			char: (typeof loc.char === 'number' ? loc.char + 1 : undefined)
		};
	}
	// 4. Data attribute fallback
	const attr = el.getAttribute && (el.getAttribute('data-source-loc') || el.getAttribute('data-vscode-source'));
	if (attr) {
		return { framework: 'attribute', raw: attr };
	}
	return null;
}`;

/**
 * Lightweight request/response CDP client bound to a single browser view via {@link IBrowserViewCDPService}.
 */
export class BrowserViewCDPSessionClient {
	private _groupId: string | undefined;
	private _sessionId: string | undefined;
	private _nextId = 1;
	private readonly _pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
	private readonly _styleSheetHeaders = new Map<string, { sourceURL?: string; sourceMapURL?: string }>();
	private readonly _disposables = new DisposableStore();

	constructor(
		private readonly cdpService: IBrowserViewCDPService,
		private readonly model: IBrowserViewModel,
	) { }

	get styleSheetHeaders(): ReadonlyMap<string, { sourceURL?: string; sourceMapURL?: string }> {
		return this._styleSheetHeaders;
	}

	async connect(): Promise<void> {
		if (this._sessionId) {
			return;
		}
		const groupId = await this.cdpService.createSessionGroup(this.model.id, this.model.network);
		this._groupId = groupId;
		this._disposables.add(this.cdpService.onCDPMessage(groupId)(msg => {
			if ('id' in msg && typeof msg.id === 'number') {
				const resp = msg as CDPResponse;
				const pending = this._pending.get(resp.id);
				if (pending) {
					this._pending.delete(resp.id);
					if (resp.error) {
						pending.reject(new Error(resp.error.message || `CDP error ${resp.error.code}`));
					} else {
						pending.resolve(resp.result);
					}
				}
			} else if ('method' in msg && msg.method === 'CSS.styleSheetAdded') {
				const params = msg.params as { header?: { styleSheetId?: string; sourceURL?: string; sourceMapURL?: string } } | undefined;
				if (params?.header?.styleSheetId) {
					this._styleSheetHeaders.set(params.header.styleSheetId, {
						sourceURL: params.header.sourceURL,
						sourceMapURL: params.header.sourceMapURL,
					});
				}
			}
		}));
		this._disposables.add(this.cdpService.onDidDestroy(groupId)(() => {
			this._groupId = undefined;
			this._sessionId = undefined;
		}));

		const targets = await this._sendBrowserCommand('Target.getTargets') as { targetInfos?: Array<{ targetId: string; type: string; vscodeBrowserViewId?: string }> };
		const target = targets.targetInfos?.find(t => t.vscodeBrowserViewId === this.model.id)
			?? targets.targetInfos?.find(t => t.type === 'page')
			?? targets.targetInfos?.[0];
		if (!target) {
			throw new Error('No CDP target found for browser view');
		}
		const attached = await this._sendBrowserCommand('Target.attachToTarget', { targetId: target.targetId, flatten: true }) as { sessionId?: string };
		if (!attached?.sessionId) {
			throw new Error('Failed to attach to CDP target');
		}
		this._sessionId = attached.sessionId;
	}

	async sendCommand(method: string, params?: unknown): Promise<unknown> {
		if (!this._sessionId) {
			await this.connect();
		}
		return this._send(method, params, this._sessionId);
	}

	private _sendBrowserCommand(method: string, params?: unknown): Promise<unknown> {
		return this._send(method, params, undefined);
	}

	private _send(method: string, params: unknown, sessionId: string | undefined): Promise<unknown> {
		const groupId = this._groupId;
		if (!groupId) {
			return Promise.reject(new Error('CDP session group is not connected'));
		}
		const id = this._nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const timeout = setTimeout(() => {
				if (this._pending.delete(id)) {
					reject(new Error(`CDP command timed out: ${method}`));
				}
			}, 4000);
			this._pending.set(id, {
				resolve: value => {
					clearTimeout(timeout);
					resolve(value);
				},
				reject: err => {
					clearTimeout(timeout);
					reject(err);
				},
			});
			void this.cdpService.sendCDPMessage(groupId, { id, method, params, sessionId }).catch(err => {
				if (this._pending.delete(id)) {
					clearTimeout(timeout);
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			});
		});
	}

	dispose(): void {
		for (const [, pending] of this._pending) {
			pending.reject(new Error('CDP session disposed'));
		}
		this._pending.clear();
		this._disposables.clear();
		const groupId = this._groupId;
		this._groupId = undefined;
		this._sessionId = undefined;
		if (groupId) {
			void this.cdpService.destroySessionGroup(groupId).catch(() => { });
		}
	}
}

export interface ICDPResolvedElement {
	readonly nodeId: number;
	readonly objectId?: string;
	readonly sourceLocation?: IBrowserElementSourceLocation;
	readonly inlineStyleSheetId?: string;
	readonly inlineStyleRange?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
	readonly inlineCssText: string;
}

/**
 * Resolve an element's CDP `nodeId`, React/Vue/Svelte/CSS SourceMap source location,
 * and inline style sheet handle for live CSS editing.
 */
export async function inspectElementViaCDP(
	client: BrowserViewCDPSessionClient,
	elementData: IElementData,
): Promise<ICDPResolvedElement | undefined> {
	await client.sendCommand('DOM.enable');
	await client.sendCommand('CSS.enable');
	await client.sendCommand('DOM.getDocument', { depth: 1 });

	const centerX = Math.max(1, Math.round(elementData.bounds.x + elementData.bounds.width / 2));
	const centerY = Math.max(1, Math.round(elementData.bounds.y + elementData.bounds.height / 2));

	let nodeId: number | undefined;
	let backendNodeId: number | undefined;
	try {
		const loc = await client.sendCommand('DOM.getNodeForLocation', {
			x: centerX,
			y: centerY,
			includeUserAgentShadowDOM: false,
		}) as { nodeId?: number; backendNodeId?: number };
		nodeId = loc?.nodeId;
		backendNodeId = loc?.backendNodeId;
		if (!nodeId && backendNodeId) {
			const pushed = await client.sendCommand('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] }) as { nodeIds?: number[] };
			nodeId = pushed?.nodeIds?.[0];
		}
	} catch {
		return undefined;
	}

	if (!nodeId) {
		return undefined;
	}

	let objectId: string | undefined;
	let sourceLocation: IBrowserElementSourceLocation | undefined;

	try {
		const resolved = await client.sendCommand('DOM.resolveNode', backendNodeId ? { backendNodeId } : { nodeId }) as { object?: { objectId?: string } };
		objectId = resolved?.object?.objectId;
		if (objectId) {
			const callResult = await client.sendCommand('Runtime.callFunctionOn', {
				objectId,
				functionDeclaration: EXTRACT_SOURCE_LOCATION_FUNCTION,
				returnByValue: true,
			}) as { result?: { value?: IRawSourceLocationPayload | null } };
			sourceLocation = parseSourceLocation(callResult?.result?.value);
		}
	} catch {
		// Fall through to CSS SourceMap extraction
	}

	let inlineStyleSheetId: string | undefined;
	let inlineStyleRange: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined;
	let inlineCssText = '';

	try {
		const inlineRes = await client.sendCommand('CSS.getInlineStylesForNode', { nodeId }) as {
			inlineStyle?: {
				styleSheetId?: string;
				cssText?: string;
				range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
			};
		};
		inlineStyleSheetId = inlineRes?.inlineStyle?.styleSheetId;
		inlineStyleRange = inlineRes?.inlineStyle?.range;
		inlineCssText = inlineRes?.inlineStyle?.cssText ?? '';
	} catch {
		// Inline style may not exist yet
	}

	// Fallback: inspect matched CSS rules + stylesheet SourceMap headers if no framework source was found
	if (!sourceLocation) {
		try {
			const matched = await client.sendCommand('CSS.getMatchedStylesForNode', { nodeId }) as {
				matchedCSSRules?: Array<{
					rule?: {
						origin?: string;
						styleSheetId?: string;
						style?: { range?: { startLine?: number; startColumn?: number } };
					};
				}>;
			};
			const rules = matched?.matchedCSSRules ?? [];
			for (let i = rules.length - 1; i >= 0; i--) {
				const rule = rules[i].rule;
				if (!rule || rule.origin !== 'regular' || !rule.styleSheetId) {
					continue;
				}
				const header = client.styleSheetHeaders.get(rule.styleSheetId);
				const sourceURL = header?.sourceURL || header?.sourceMapURL;
				if (sourceURL) {
					sourceLocation = parseSourceLocation({
						framework: 'css-sourcemap',
						sourceURL,
						lineNumber: typeof rule.style?.range?.startLine === 'number' ? rule.style.range.startLine + 1 : 1,
						columnNumber: typeof rule.style?.range?.startColumn === 'number' ? rule.style.range.startColumn + 1 : undefined,
					});
					if (sourceLocation) {
						break;
					}
				}
			}
		} catch {
			// Ignore matched style lookup errors
		}
	}

	return {
		nodeId,
		objectId,
		sourceLocation,
		inlineStyleSheetId,
		inlineStyleRange,
		inlineCssText,
	};
}

/**
 * Convenience helper for extracting just the component/CSS source location via CDP.
 */
export async function extractElementSourceViaCDP(
	cdpService: IBrowserViewCDPService,
	model: IBrowserViewModel,
	elementData: IElementData,
): Promise<IBrowserElementSourceLocation | undefined> {
	const client = new BrowserViewCDPSessionClient(cdpService, model);
	try {
		const inspected = await inspectElementViaCDP(client, elementData);
		return inspected?.sourceLocation;
	} catch {
		return undefined;
	} finally {
		client.dispose();
	}
}

interface ISliderControlSpec {
	readonly property: string;
	readonly label: string;
	readonly min: number;
	readonly max: number;
	readonly step: number;
	readonly unit: string;
}

const LIVE_CSS_SLIDER_SPECS: readonly ISliderControlSpec[] = [
	{ property: 'padding', label: 'Padding', min: 0, max: 64, step: 1, unit: 'px' },
	{ property: 'margin', label: 'Margin', min: 0, max: 64, step: 1, unit: 'px' },
	{ property: 'gap', label: 'Gap', min: 0, max: 48, step: 1, unit: 'px' },
	{ property: 'border-radius', label: 'Radius', min: 0, max: 48, step: 1, unit: 'px' },
	{ property: 'font-size', label: 'Font Size', min: 10, max: 48, step: 1, unit: 'px' },
	{ property: 'line-height', label: 'Line Height', min: 1, max: 2.5, step: 0.05, unit: '' },
	{ property: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.05, unit: '' },
];

/**
 * Design Studio 2.0 Live CSS Inspector contribution.
 *
 * Reserves a 260px right-hand gutter via {@link beforeContainerLayout} so the native
 * `WebContentsView` physically shrinks and never occludes the live CSS slider drawer.
 * Drives 60fps rAF-coalesced `CSS.setStyleTexts` edits and supports one-click
 * Jump-to-Source (`file://` & `aexus-ssh://`), Copy Diff, and Send-to-Chat bundle.
 */
export class BrowserEditorLiveInspectContribution extends BrowserEditorContribution {
	private readonly _isOpenContext: IContextKey<boolean>;
	private _isOpen = false;
	private _drawerElement: HTMLElement | undefined;
	private _bodyElement: HTMLElement | undefined;
	private _diffPreviewElement: HTMLElement | undefined;

	private readonly _cdpClient = this._register(new MutableDisposable<BrowserViewCDPSessionClient>());
	private readonly _bodyDisposables = this._register(new DisposableStore());

	private _selectedElementLabel = '';
	private _selectedElementUrl: string | undefined;
	private _resolvedElement: ICDPResolvedElement | undefined;
	private _baselineValues = new Map<string, string>();
	private _currentValues = new Map<string, string>();
	private _pendingStyleRaf: number | undefined;
	private _latestCssTextToApply: string | undefined;

	constructor(
		editor: BrowserEditor,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IBrowserViewCDPService private readonly cdpService: IBrowserViewCDPService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@INotificationService private readonly notificationService: INotificationService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IEditorService private readonly editorService: IEditorService,
		@IChatWidgetService private readonly chatWidgetService: IChatWidgetService,
		@ILogService private readonly logService: ILogService,
	) {
		super(editor);
		this._isOpenContext = CONTEXT_BROWSER_LIVE_INSPECT_OPEN.bindTo(contextKeyService);
	}

	get isOpen(): boolean {
		return this._isOpen;
	}

	setOpen(open: boolean): void {
		if (this._isOpen === open) {
			return;
		}
		this._isOpen = open;
		this._isOpenContext.set(open);
		if (this._drawerElement) {
			this._drawerElement.style.display = open ? 'flex' : 'none';
		}
		this.editor.layoutBrowserContainer();
		if (!open) {
			this._cdpClient.clear();
		}
	}

	toggle(): void {
		this.setOpen(!this._isOpen);
	}

	override beforeContainerLayout(): IContainerLayoutOverride | undefined {
		return computeLiveInspectLayoutPadding(this._isOpen);
	}

	override onContainerCreated(container: HTMLElement): void {
		const wrapper = container.parentElement;
		if (!wrapper) {
			return;
		}

		const drawer = $('.browser-live-inspect-drawer');
		drawer.style.display = this._isOpen ? 'flex' : 'none';
		drawer.style.width = `${LIVE_INSPECT_DRAWER_WIDTH}px`;

		const header = $('.browser-live-inspect-header');
		const title = $('span.browser-live-inspect-title', undefined, localize('browser.liveInspect.title', "Design Studio"));
		const pickBtn = $('button.browser-live-inspect-icon-btn');
		pickBtn.title = localize('browser.liveInspect.pickElement', "Pick Element");
		pickBtn.appendChild($(`span.${ThemeIcon.asClassName(Codicon.inspect).replace(/\s+/g, '.')}`));
		this._register(addDisposableListener(pickBtn, EventType.CLICK, () => {
			const model = this.editor.model;
			if (model) {
				this.editor.ensureBrowserFocus();
				void model.toggleElementSelection(true, { continuous: false, mode: BrowserElementSelectionMode.Select });
			}
		}));

		const closeBtn = $('button.browser-live-inspect-icon-btn');
		closeBtn.title = localize('browser.liveInspect.close', "Close Design Studio");
		closeBtn.appendChild($(`span.${ThemeIcon.asClassName(Codicon.close).replace(/\s+/g, '.')}`));
		this._register(addDisposableListener(closeBtn, EventType.CLICK, () => this.setOpen(false)));

		const headerActions = $('.browser-live-inspect-header-actions');
		headerActions.appendChild(pickBtn);
		headerActions.appendChild(closeBtn);
		header.appendChild(title);
		header.appendChild(headerActions);

		const body = $('.browser-live-inspect-body');
		const diffPreview = $('pre.browser-live-inspect-diff');
		const footer = $('.browser-live-inspect-footer');

		const copyBtn = $('button.browser-live-inspect-action-btn', undefined, localize('browser.liveInspect.copyDiff', "Copy Diff"));
		this._register(addDisposableListener(copyBtn, EventType.CLICK, () => void this._copyDiffToClipboard()));

		const sendBtn = $('button.browser-live-inspect-action-btn.primary', undefined, localize('browser.liveInspect.sendToChat', "Send to Chat"));
		this._register(addDisposableListener(sendBtn, EventType.CLICK, () => void this._sendBundleToChat()));

		const resetBtn = $('button.browser-live-inspect-action-btn', undefined, localize('browser.liveInspect.reset', "Reset"));
		this._register(addDisposableListener(resetBtn, EventType.CLICK, () => void this._resetStyles()));

		footer.appendChild(copyBtn);
		footer.appendChild(sendBtn);
		footer.appendChild(resetBtn);

		drawer.appendChild(header);
		drawer.appendChild(body);
		drawer.appendChild(diffPreview);
		drawer.appendChild(footer);
		wrapper.appendChild(drawer);

		this._drawerElement = drawer;
		this._bodyElement = body;
		this._diffPreviewElement = diffPreview;
		this._renderEmptyState();
	}

	protected override onModelAttached(model: IBrowserViewModel, store: DisposableStore): void {
		store.add(model.onDidSelectElement(data => {
			if (this._isOpen) {
				void this._inspectSelectedElement(model, data);
			}
		}));
		store.add(model.onDidNavigate(() => {
			this._resolvedElement = undefined;
			this._baselineValues.clear();
			this._currentValues.clear();
			this._renderEmptyState();
		}));
	}

	override onModelDetached(): void {
		this._cancelPendingStyleRaf();
		this._cdpClient.clear();
		this._resolvedElement = undefined;
		this._baselineValues.clear();
		this._currentValues.clear();
		this._renderEmptyState();
	}

	override dispose(): void {
		this._cancelPendingStyleRaf();
		super.dispose();
	}

	private async _inspectSelectedElement(model: IBrowserViewModel, data: IElementData): Promise<void> {
		const lastAncestor = data.ancestors?.[data.ancestors.length - 1];
		this._selectedElementLabel = lastAncestor
			? `${lastAncestor.tagName}${lastAncestor.id ? `#${lastAncestor.id}` : ''}${lastAncestor.classNames?.length ? `.${lastAncestor.classNames.slice(0, 2).join('.')}` : ''}`
			: 'element';
		this._selectedElementUrl = data.url ?? model.url;
		this._baselineValues.clear();
		this._currentValues.clear();

		// Capture baseline computed values from elementData
		for (const spec of LIVE_CSS_SLIDER_SPECS) {
			const val = data.computedStyles?.[spec.property] ?? '';
			this._baselineValues.set(spec.property, val);
		}
		for (const colorProp of ['color', 'background-color']) {
			const val = data.computedStyles?.[colorProp] ?? '';
			this._baselineValues.set(colorProp, val);
		}

		try {
			const client = new BrowserViewCDPSessionClient(this.cdpService, model);
			this._cdpClient.value = client;
			this._resolvedElement = await inspectElementViaCDP(client, data);
		} catch (error) {
			this.logService.warn('[BrowserEditorLiveInspect] CDP inspect failed:', error);
			this._resolvedElement = undefined;
		}

		this._renderControls();
	}

	private _renderEmptyState(): void {
		if (!this._bodyElement) {
			return;
		}
		this._bodyDisposables.clear();
		clearNode(this._bodyElement);
		if (this._diffPreviewElement) {
			this._diffPreviewElement.textContent = '';
			this._diffPreviewElement.style.display = 'none';
		}
		const empty = $('.browser-live-inspect-empty', undefined, localize(
			'browser.liveInspect.empty',
			"Click Pick Element to inspect source location and tweak CSS live at 60fps."
		));
		this._bodyElement.appendChild(empty);
	}

	private _renderControls(): void {
		if (!this._bodyElement) {
			return;
		}
		this._bodyDisposables.clear();
		clearNode(this._bodyElement);

		const elHeader = $('.browser-live-inspect-element-info');
		elHeader.appendChild($('div.browser-live-inspect-selector', undefined, this._selectedElementLabel));

		const src = this._resolvedElement?.sourceLocation;
		if (src) {
			const sourceBtn = $('button.browser-live-inspect-source-link');
			const compPrefix = src.componentName ? `${src.componentName} · ` : '';
			sourceBtn.textContent = `${compPrefix}${src.filePath}:${src.lineNumber}`;
			sourceBtn.title = localize('browser.liveInspect.jumpSourceTitle', "Click or Cmd+Click to open {0}:{1}", src.filePath, src.lineNumber);
			this._bodyDisposables.add(addDisposableListener(sourceBtn, EventType.CLICK, () => {
				void this.openSourceLocation(src);
			}));
			elHeader.appendChild(sourceBtn);
		}
		this._bodyElement.appendChild(elHeader);

		const slidersContainer = $('.browser-live-inspect-sliders');
		for (const spec of LIVE_CSS_SLIDER_SPECS) {
			const row = $('.browser-live-inspect-row');
			const labelRow = $('.browser-live-inspect-row-header');
			const labelEl = $('span', undefined, spec.label);
			const initialNum = parseNumericCssValue(this._baselineValues.get(spec.property), spec.min, spec.max);
			const valueEl = $('span.browser-live-inspect-value', undefined, `${initialNum}${spec.unit}`);
			labelRow.appendChild(labelEl);
			labelRow.appendChild(valueEl);

			const slider = $('input.browser-live-inspect-slider') as HTMLInputElement;
			slider.type = 'range';
			slider.min = String(spec.min);
			slider.max = String(spec.max);
			slider.step = String(spec.step);
			slider.value = String(initialNum);

			this._bodyDisposables.add(addDisposableListener(slider, EventType.INPUT, () => {
				const formatted = `${slider.value}${spec.unit}`;
				valueEl.textContent = formatted;
				this._onPropertyTweaked(spec.property, formatted);
			}));

			row.appendChild(labelRow);
			row.appendChild(slider);
			slidersContainer.appendChild(row);
		}
		this._bodyElement.appendChild(slidersContainer);
		this._updateDiffPreview();
	}

	private _onPropertyTweaked(property: string, value: string): void {
		this._currentValues.set(property, value);
		this._updateDiffPreview();

		const baseText = this._resolvedElement?.inlineCssText ?? '';
		this._latestCssTextToApply = mergeInlineCssDeclarations(baseText, this._currentValues);

		if (this._pendingStyleRaf === undefined) {
			this._pendingStyleRaf = this.editor.window.requestAnimationFrame(() => {
				this._pendingStyleRaf = undefined;
				const cssText = this._latestCssTextToApply;
				if (cssText !== undefined) {
					void this._applyCssTextViaCDP(cssText);
				}
			});
		}
	}

	private async _applyCssTextViaCDP(cssText: string): Promise<void> {
		const client = this._cdpClient.value;
		const resolved = this._resolvedElement;
		if (!client || !resolved) {
			return;
		}
		try {
			if (resolved.inlineStyleSheetId && resolved.inlineStyleRange) {
				const result = await client.sendCommand('CSS.setStyleTexts', {
					edits: [{
						styleSheetId: resolved.inlineStyleSheetId,
						range: resolved.inlineStyleRange,
						text: cssText,
					}],
				}) as { styles?: Array<{ range?: { startLine: number; startColumn: number; endLine: number; endColumn: number } }> };
				const updatedRange = result?.styles?.[0]?.range;
				if (updatedRange) {
					this._resolvedElement = { ...resolved, inlineStyleRange: updatedRange };
				}
			} else if (resolved.objectId) {
				await client.sendCommand('Runtime.callFunctionOn', {
					objectId: resolved.objectId,
					functionDeclaration: `function(text) { this.setAttribute('style', text); }`,
					arguments: [{ value: cssText }],
				});
			}
		} catch (error) {
			this.logService.debug('[BrowserEditorLiveInspect] Failed to apply live CSS:', error);
		}
	}

	private _collectDeltas(): ICssStyleDeltaEntry[] {
		const deltas: ICssStyleDeltaEntry[] = [];
		for (const [property, after] of this._currentValues) {
			const before = this._baselineValues.get(property) ?? '';
			if (before !== after) {
				deltas.push({ property, before, after });
			}
		}
		return deltas;
	}

	private _updateDiffPreview(): void {
		if (!this._diffPreviewElement) {
			return;
		}
		const diff = formatLiveInspectCssDiff(this._collectDeltas());
		this._diffPreviewElement.textContent = diff;
		this._diffPreviewElement.style.display = diff ? 'block' : 'none';
	}

	private async _copyDiffToClipboard(): Promise<void> {
		const deltas = this._collectDeltas();
		if (deltas.length === 0) {
			this.notificationService.status(localize('browser.liveInspect.noChanges', "No live CSS changes to copy."), { hideAfter: 3000 });
			return;
		}
		const markdown = formatLiveInspectBundle({
			elementLabel: this._selectedElementLabel,
			url: this._selectedElementUrl,
			sourceLocation: this._resolvedElement?.sourceLocation,
			deltas,
		});
		await this.clipboardService.writeText(markdown);
		this.notificationService.status(
			localize('browser.liveInspect.copied', "$(check) Copied live CSS diff ({0} changes) to clipboard", deltas.length),
			{ hideAfter: 4000 }
		);
	}

	private async _sendBundleToChat(): Promise<void> {
		const deltas = this._collectDeltas();
		const markdown = formatLiveInspectBundle({
			elementLabel: this._selectedElementLabel || 'element',
			url: this._selectedElementUrl,
			sourceLocation: this._resolvedElement?.sourceLocation,
			deltas,
		});

		const visibleWidget = this._findVisibleNativeChatWidget();
		if (visibleWidget?.attachmentModel) {
			const entry: IChatRequestVariableEntry = {
				id: 'browser-live-css-' + Date.now(),
				name: `${this._selectedElementLabel || 'element'} CSS Diff`,
				fullName: `${this._selectedElementLabel || 'element'} CSS Diff`,
				value: markdown,
				modelDescription: 'Live CSS diff and component source location from Aexus Design Studio.',
				kind: 'element',
				icon: ThemeIcon.fromId(Codicon.symbolColor.id),
			};
			visibleWidget.attachmentModel.addContext(entry);
			this.notificationService.status(
				localize('browser.liveInspect.sentToChat', "$(check) Attached live CSS diff to chat"),
				{ hideAfter: 3000 }
			);
			return;
		}

		await this.clipboardService.writeText(markdown);
		this.notificationService.status(
			localize('browser.liveInspect.copiedBundle', "$(check) Copied Design Studio CSS bundle to clipboard (no visible native chat)"),
			{ hideAfter: 4000 }
		);
	}

	private async _resetStyles(): Promise<void> {
		this._currentValues.clear();
		this._updateDiffPreview();
		await this._applyCssTextViaCDP(this._resolvedElement?.inlineCssText ?? '');
		this._renderControls();
	}

	async openSourceLocation(location: IBrowserElementSourceLocation): Promise<boolean> {
		const folders = this.workspaceContextService.getWorkspace().folders;
		const uri = resolveSourceLocationUri(location.filePath, folders);
		if (!uri) {
			return false;
		}
		await this.editorService.openEditor({
			resource: uri,
			options: {
				selection: {
					startLineNumber: location.lineNumber,
					startColumn: location.columnNumber ?? 1,
				},
				preserveFocus: false,
			},
		});
		return true;
	}

	private _findVisibleNativeChatWidget(): IChatWidget | undefined {
		const lastFocused = this.chatWidgetService.lastFocusedWidget;
		if (lastFocused?.domNode && lastFocused.domNode.offsetParent !== null) {
			return lastFocused;
		}
		for (const widget of this.chatWidgetService.getAllWidgets()) {
			if (widget.domNode && widget.domNode.offsetParent !== null) {
				return widget;
			}
		}
		return undefined;
	}

	private _cancelPendingStyleRaf(): void {
		if (this._pendingStyleRaf !== undefined) {
			this.editor.window.cancelAnimationFrame(this._pendingStyleRaf);
			this._pendingStyleRaf = undefined;
		}
	}
}

function parseNumericCssValue(raw: string | undefined, min: number, max: number): number {
	if (!raw) {
		return min;
	}
	const parsed = parseFloat(raw);
	if (!Number.isFinite(parsed)) {
		return min;
	}
	return Math.max(min, Math.min(max, parsed));
}

function mergeInlineCssDeclarations(baseCssText: string, overrides: ReadonlyMap<string, string>): string {
	const map = new Map<string, string>();
	for (const part of baseCssText.split(';')) {
		const idx = part.indexOf(':');
		if (idx === -1) {
			continue;
		}
		const prop = part.slice(0, idx).trim();
		const val = part.slice(idx + 1).trim();
		if (prop && val) {
			map.set(prop, val);
		}
	}
	for (const [prop, val] of overrides) {
		map.set(prop, val);
	}
	return [...map.entries()].map(([k, v]) => `${k}: ${v};`).join(' ');
}

BrowserEditor.registerContribution(BrowserEditorLiveInspectContribution);

class ToggleBrowserLiveInspectAction extends Action2 {
	static readonly ID = 'workbench.action.browser.toggleLiveInspect';

	constructor() {
		super({
			id: ToggleBrowserLiveInspectAction.ID,
			title: localize2('browser.toggleLiveInspect', 'Design Studio: Toggle Live CSS Inspector'),
			category: BrowserActionCategory,
			icon: Codicon.symbolColor,
			f1: true,
			toggled: CONTEXT_BROWSER_LIVE_INSPECT_OPEN,
			precondition: ContextKeyExpr.and(BROWSER_EDITOR_ACTIVE, CONTEXT_BROWSER_HAS_URL, CONTEXT_BROWSER_HAS_ERROR.negate()),
			menu: {
				id: MenuId.BrowserActionsToolbar,
				group: BrowserActionGroup.Tools,
				order: 2,
			},
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyMod.Alt | KeyCode.KeyI,
				when: BROWSER_EDITOR_ACTIVE,
			},
		});
	}

	override run(accessor: ServicesAccessor, browserEditor = accessor.get(IEditorService).activeEditorPane): void {
		if (browserEditor instanceof BrowserEditor) {
			browserEditor.getContribution(BrowserEditorLiveInspectContribution)?.toggle();
		}
	}
}

registerAction2(ToggleBrowserLiveInspectAction);
