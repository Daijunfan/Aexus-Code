/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, EventType } from '../../../../base/browser/dom.js';
import { Emitter, Event, ValueWithChangeEvent } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IMarker, IMarkerService, MarkerSeverity } from '../../../../platform/markers/common/markers.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import {
	IMultiDiffSourceResolver,
	IMultiDiffSourceResolverService,
	IResolvedMultiDiffSource,
	MultiDiffEditorItem,
} from '../../multiDiffEditor/browser/multiDiffSourceResolverService.js';
import { adeBi } from '../common/adeLocalization.js';

export const AEXUS_MULTIBUFFER_SCHEME = 'aexus-multibuffer';
export const AEXUS_OPEN_PROBLEMS_MULTIBUFFER_COMMAND_ID = 'aexus.multibuffer.openProblems';
export const AEXUS_SAVE_ALL_MULTIBUFFER_COMMAND_ID = 'aexus.multibuffer.saveAll';
export const DEFAULT_MULTIBUFFER_CONTEXT_LINES = 8;
export const QUICK_EDIT_HOVER_PEEK_DELAY_MS = 250;

export interface IMultibufferSourceLocation {
	readonly uri: URI;
	readonly startLineNumber: number;
	readonly endLineNumber: number;
	readonly message?: string;
	readonly severity?: MarkerSeverity;
	readonly sourceLabel?: string;
}

export interface IMultibufferSlice {
	readonly uri: URI;
	readonly startLineNumber: number;
	readonly endLineNumber: number;
	readonly anchorLines: readonly number[];
	readonly messages: readonly string[];
}

export interface IMultibufferDocumentGroup {
	readonly uri: URI;
	readonly slices: readonly IMultibufferSlice[];
}

export interface IAggregateMultibufferOptions {
	readonly contextLines?: number;
	readonly maxLinesByUri?: ReadonlyMap<string, number>;
}

/**
 * Pure slice aggregation engine for Cross-File Editable Multibuffer:
 * - Expands each problem/reference location by `±contextLines` (default `±8`).
 * - Clamps ranges to `[1, maxLines]` when line counts are known.
 * - Merges overlapping or adjacent (`next.start <= prev.end + 1`) slices within each file.
 * - Returns deterministically ordered file groups with ascending line slices.
 */
export function aggregateMultibufferSlices(
	locations: readonly IMultibufferSourceLocation[],
	options?: IAggregateMultibufferOptions,
): readonly IMultibufferDocumentGroup[] {
	const contextLines = Math.max(0, Math.floor(options?.contextLines ?? DEFAULT_MULTIBUFFER_CONTEXT_LINES));
	const byUri = new Map<string, { uri: URI; raw: IMultibufferSourceLocation[] }>();

	for (const loc of locations) {
		const key = loc.uri.toString();
		let bucket = byUri.get(key);
		if (!bucket) {
			bucket = { uri: loc.uri, raw: [] };
			byUri.set(key, bucket);
		}
		bucket.raw.push(loc);
	}

	const groups: IMultibufferDocumentGroup[] = [];
	const sortedEntries = [...byUri.entries()].sort(([a], [b]) => a.localeCompare(b));

	for (const [uriKey, bucket] of sortedEntries) {
		const maxLine = options?.maxLinesByUri?.get(uriKey);
		const expanded = bucket.raw
			.map(loc => {
				const rawStart = Math.max(1, Math.floor(loc.startLineNumber));
				const rawEnd = Math.max(rawStart, Math.floor(loc.endLineNumber));
				const start = Math.max(1, rawStart - contextLines);
				const unclampedEnd = rawEnd + contextLines;
				const end = maxLine !== undefined && maxLine >= 1 ? Math.min(maxLine, unclampedEnd) : unclampedEnd;
				return {
					start,
					end,
					anchorLine: rawStart,
					message: loc.message?.trim() || loc.sourceLabel?.trim() || '',
				};
			})
			.sort((a, b) => a.start - b.start || a.end - b.end);

		const merged: IMultibufferSlice[] = [];
		for (const item of expanded) {
			const prev = merged[merged.length - 1];
			if (prev && item.start <= prev.endLineNumber + 1) {
				const anchors = prev.anchorLines.includes(item.anchorLine)
					? prev.anchorLines
					: [...prev.anchorLines, item.anchorLine];
				const messages = item.message && !prev.messages.includes(item.message)
					? [...prev.messages, item.message]
					: prev.messages;
				merged[merged.length - 1] = {
					uri: bucket.uri,
					startLineNumber: prev.startLineNumber,
					endLineNumber: Math.max(prev.endLineNumber, item.end),
					anchorLines: anchors,
					messages,
				};
			} else {
				merged.push({
					uri: bucket.uri,
					startLineNumber: item.start,
					endLineNumber: item.end,
					anchorLines: [item.anchorLine],
					messages: item.message ? [item.message] : [],
				});
			}
		}

		groups.push({
			uri: bucket.uri,
			slices: merged,
		});
	}

	return groups;
}

/**
 * Converts VS Code `IMarker[]` diagnostics into `IMultibufferSourceLocation[]`.
 */
export function markersToMultibufferLocations(markers: readonly IMarker[]): readonly IMultibufferSourceLocation[] {
	return markers.map(m => ({
		uri: m.resource,
		startLineNumber: m.startLineNumber,
		endLineNumber: m.endLineNumber,
		message: m.message,
		severity: m.severity,
		sourceLabel: m.source,
	}));
}

export interface IMultibufferSaveAllResult {
	readonly savedUris: readonly URI[];
	readonly failedUris: readonly URI[];
}

/**
 * Multi-document editable slice model backing the Cross-File Editable Multibuffer.
 * Maps directly onto `MultiDiffEditorItem[]` using live workspace URIs as `modifiedUri`
 * so edits apply directly to the underlying `ITextModel`s and save in one shot via `saveAll()`.
 */
export class AdeEditableMultibufferModel extends Disposable {
	private readonly _onDidChange = this._register(new Emitter<readonly IMultibufferDocumentGroup[]>());
	readonly onDidChange: Event<readonly IMultibufferDocumentGroup[]> = this._onDidChange.event;

	private _groups: readonly IMultibufferDocumentGroup[] = [];
	private _title: string;

	constructor(
		title: string,
		initialLocations: readonly IMultibufferSourceLocation[] = [],
		private readonly contextLines: number = DEFAULT_MULTIBUFFER_CONTEXT_LINES,
	) {
		super();
		this._title = title;
		if (initialLocations.length > 0) {
			this._groups = aggregateMultibufferSlices(initialLocations, { contextLines });
		}
	}

	get title(): string {
		return this._title;
	}

	get groups(): readonly IMultibufferDocumentGroup[] {
		return this._groups;
	}

	get participatingUris(): readonly URI[] {
		return this._groups.map(g => g.uri);
	}

	setLocations(
		locations: readonly IMultibufferSourceLocation[],
		options?: { readonly title?: string; readonly maxLinesByUri?: ReadonlyMap<string, number> },
	): readonly IMultibufferDocumentGroup[] {
		if (options?.title) {
			this._title = options.title;
		}
		this._groups = aggregateMultibufferSlices(locations, {
			contextLines: this.contextLines,
			maxLinesByUri: options?.maxLinesByUri,
		});
		this._onDidChange.fire(this._groups);
		return this._groups;
	}

	/**
	 * Produces `MultiDiffEditorItem[]` for `MultiDiffEditorWidget` / `MultiDiffEditor`.
	 * Both `originalUri` and `modifiedUri` point to the live editable document URI so the
	 * user can edit across all participating files continuously without losing syntax or LSP.
	 */
	toMultiDiffItems(): readonly MultiDiffEditorItem[] {
		return this._groups.map(g => new MultiDiffEditorItem(
			g.uri,
			g.uri,
			g.uri,
			`${g.slices.length} slice${g.slices.length === 1 ? '' : 's'}`,
		));
	}

	/**
	 * One-shot `Cmd+S` save-all across every participating editable file in this multibuffer.
	 */
	async saveAll(textFileService: Pick<ITextFileService, 'save' | 'isDirty'>): Promise<IMultibufferSaveAllResult> {
		const savedUris: URI[] = [];
		const failedUris: URI[] = [];
		await Promise.all(this.participatingUris.map(async uri => {
			if (!textFileService.isDirty(uri)) {
				return;
			}
			try {
				const ok = await textFileService.save(uri);
				if (ok) {
					savedUris.push(uri);
				} else {
					failedUris.push(uri);
				}
			} catch {
				failedUris.push(uri);
			}
		}));
		return { savedUris, failedUris };
	}
}

/**
 * Resolves `aexus-multibuffer://...` URIs into `IResolvedMultiDiffSource` for `MultiDiffEditor`.
 */
export class AdeEditableMultibufferSourceResolver implements IMultiDiffSourceResolver {
	private readonly modelsByKey = new Map<string, AdeEditableMultibufferModel>();

	registerModel(key: string, model: AdeEditableMultibufferModel): URI {
		this.modelsByKey.set(key, model);
		return URI.from({
			scheme: AEXUS_MULTIBUFFER_SCHEME,
			authority: 'session',
			path: `/${encodeURIComponent(key)}`,
		});
	}

	getModel(key: string): AdeEditableMultibufferModel | undefined {
		return this.modelsByKey.get(key);
	}

	getLatestModel(): AdeEditableMultibufferModel | undefined {
		let last: AdeEditableMultibufferModel | undefined;
		for (const m of this.modelsByKey.values()) {
			last = m;
		}
		return last;
	}

	canHandleUri(uri: URI): boolean {
		return uri.scheme === AEXUS_MULTIBUFFER_SCHEME;
	}

	async resolveDiffSource(uri: URI): Promise<IResolvedMultiDiffSource> {
		const key = decodeURIComponent(uri.path.replace(/^\/+/, ''));
		const model = this.modelsByKey.get(key);
		if (!model) {
			return {
				resources: ValueWithChangeEvent.const([]),
				label: ValueWithChangeEvent.const('Editable Multibuffer (Empty)'),
			};
		}
		return {
			resources: ValueWithChangeEvent.const(model.toMultiDiffItems()),
			label: ValueWithChangeEvent.const(model.title),
		};
	}
}

export interface IQuickEditHoverTarget {
	readonly uri: URI;
	readonly lineNumber: number;
	readonly column: number;
}

/**
 * `Cmd+Alt` (macOS) / `Ctrl+Alt` (Win/Linux) 250ms hover quick-edit peek helper.
 * Fires `onTriggerPeek` only when the modifier chord is held over a valid editor position
 * continuously for `delayMs` (default 250ms). Cancels cleanly on mouse leave, keyup, or scroll.
 */
export class AdeQuickEditHoverPeekController extends Disposable {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private pendingTarget: IQuickEditHoverTarget | undefined;

	constructor(
		private readonly editor: Pick<ICodeEditor, 'onMouseMove' | 'onMouseLeave' | 'onDidScrollChange' | 'getModel' | 'getDomNode'>,
		private readonly onTriggerPeek: (target: IQuickEditHoverTarget) => void,
		private readonly delayMs: number = QUICK_EDIT_HOVER_PEEK_DELAY_MS,
	) {
		super();

		this._register(this.editor.onMouseMove(ev => {
			const e = ev.event;
			const chordHeld = isMacintosh ? (e.metaKey && e.altKey) : (e.ctrlKey && e.altKey);
			const model = this.editor.getModel();
			const pos = ev.target.position;
			if (!chordHeld || !model || !pos) {
				this.cancelPending();
				return;
			}
			const samePos = this.pendingTarget
				&& this.pendingTarget.uri.toString() === model.uri.toString()
				&& this.pendingTarget.lineNumber === pos.lineNumber
				&& this.pendingTarget.column === pos.column;
			if (samePos) {
				return;
			}
			this.cancelPending();
			this.pendingTarget = {
				uri: model.uri,
				lineNumber: pos.lineNumber,
				column: pos.column,
			};
			this.timer = setTimeout(() => {
				const target = this.pendingTarget;
				this.timer = undefined;
				this.pendingTarget = undefined;
				if (target) {
					this.onTriggerPeek(target);
				}
			}, this.delayMs);
		}));

		this._register(this.editor.onMouseLeave(() => this.cancelPending()));
		this._register(this.editor.onDidScrollChange(() => this.cancelPending()));

		const domNode = this.editor.getDomNode();
		if (domNode) {
			this._register(addDisposableListener(domNode, EventType.KEY_UP, () => this.cancelPending()));
		}
	}

	cancelPending(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.pendingTarget = undefined;
	}

	override dispose(): void {
		this.cancelPending();
		super.dispose();
	}
}

let multibufferActionsRegistered = false;
const sharedMultibufferResolver = new AdeEditableMultibufferSourceResolver();

export function getSharedAdeMultibufferResolver(): AdeEditableMultibufferSourceResolver {
	return sharedMultibufferResolver;
}

/**
 * Clean registration hook for `ade.contribution.ts`.
 */
export function registerAdeEditableMultibufferContributions(
	multiDiffSourceResolverService?: IMultiDiffSourceResolverService,
): IDisposable {
	const store = new DisposableStore();
	if (multiDiffSourceResolverService) {
		store.add(multiDiffSourceResolverService.registerResolver(sharedMultibufferResolver));
	}
	if (!multibufferActionsRegistered) {
		multibufferActionsRegistered = true;

		registerAction2(class OpenProblemsMultibufferAction extends Action2 {
			constructor() {
				super({
					id: AEXUS_OPEN_PROBLEMS_MULTIBUFFER_COMMAND_ID,
					title: localize2('aexusOpenProblemsMultibuffer', "Aexus: Open Workspace Problems in Editable Multibuffer"),
					category: localize2('aexusCategory', "Aexus"),
					f1: true,
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				const markerService = accessor.get(IMarkerService);
				const editorService = accessor.get(IEditorService);
				const notifications = accessor.get(INotificationService);

				const markers = markerService.read({ severities: MarkerSeverity.Error | MarkerSeverity.Warning });
				if (markers.length === 0) {
					notifications.status(
						adeBi(localize('adeMultibufferNoProblems', "No workspace problems to open in multibuffer."), '当前工作区暂无问题条目。'),
						{ hideAfter: 2500 },
					);
					return;
				}
				const locations = markersToMultibufferLocations(markers);
				const model = new AdeEditableMultibufferModel(
					adeBi(localize('adeMultibufferProblemsTitle', "Problems Multibuffer ({0})", markers.length), '问题多文件编辑缓冲 ({0})', markers.length),
					locations,
				);
				const uri = sharedMultibufferResolver.registerModel('problems', model);
				await editorService.openEditor({
					multiDiffSource: uri,
					label: model.title,
					options: { preserveFocus: false },
				});
			}
		});

		registerAction2(class SaveAllMultibufferAction extends Action2 {
			constructor() {
				super({
					id: AEXUS_SAVE_ALL_MULTIBUFFER_COMMAND_ID,
					title: localize2('aexusSaveAllMultibuffer', "Aexus: Save All Files in Editable Multibuffer"),
					category: localize2('aexusCategory', "Aexus"),
					f1: true,
					keybinding: {
						primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyS,
						weight: KeybindingWeight.WorkbenchContrib,
					},
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				const textFileService = accessor.get(ITextFileService);
				const notifications = accessor.get(INotificationService);
				const model = sharedMultibufferResolver.getLatestModel();
				if (!model) {
					return;
				}
				const res = await model.saveAll(textFileService);
				if (res.savedUris.length > 0) {
					notifications.status(
						adeBi(localize('adeMultibufferSavedAll', "Saved {0} multibuffer files", res.savedUris.length), '已一键保存 {0} 个多文件缓冲文件', res.savedUris.length),
						{ hideAfter: 2200 },
					);
				}
			}
		});
	}
	return store;
}
