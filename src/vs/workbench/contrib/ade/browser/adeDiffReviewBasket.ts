/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { basename, extname, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor, isCodeEditor, isDiffEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { createDecorator, IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { MultiDiffEditor } from '../../multiDiffEditor/browser/multiDiffEditor.js';
import { IAdeProjectsService } from '../common/ade.js';
import { IAdeContextDropResult, IAdeContextDropService } from './adeContextDropService.js';

export const ADE_ADD_DIFF_REVIEW_NOTE_COMMAND_ID = 'aexus.ade.addDiffReviewNote';
export const ADE_SEND_DIFF_REVIEW_BASKET_COMMAND_ID = 'aexus.ade.sendDiffReviewBasket';
export const ADE_MANAGE_DIFF_REVIEW_BASKET_COMMAND_ID = 'aexus.ade.manageDiffReviewBasket';
export const ADE_CLEAR_DIFF_REVIEW_BASKET_COMMAND_ID = 'aexus.ade.clearDiffReviewBasket';

export interface IAdeReviewAnnotation {
	readonly id: string;
	readonly resource: URI;
	readonly relativePath: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly note: string;
	readonly codeSnippet?: string;
	readonly languageId?: string;
	readonly createdAt: number;
}

export interface IAdeReviewBasketSummary {
	readonly noteCount: number;
	readonly fileCount: number;
}

export interface IAdeAddReviewNoteInput {
	readonly resource: URI;
	readonly relativePath?: string;
	readonly startLine: number;
	readonly endLine?: number;
	readonly note: string;
	readonly codeSnippet?: string;
	readonly languageId?: string;
}

export const IAdeDiffReviewBasketService = createDecorator<IAdeDiffReviewBasketService>('adeDiffReviewBasketService');

export interface IAdeDiffReviewBasketService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;

	getNotes(): readonly IAdeReviewAnnotation[];
	getSummary(): IAdeReviewBasketSummary;
	addNote(input: IAdeAddReviewNoteInput): IAdeReviewAnnotation;
	removeNote(id: string): boolean;
	clear(): void;
	formatMarkdown(): string;
	deliverToChat(clearAfterSend?: boolean): Promise<IAdeContextDropResult | undefined>;
}

const EXT_TO_LANG: Readonly<Record<string, string>> = {
	'.ts': 'ts',
	'.tsx': 'tsx',
	'.js': 'js',
	'.jsx': 'jsx',
	'.mjs': 'js',
	'.cjs': 'js',
	'.py': 'python',
	'.rs': 'rust',
	'.go': 'go',
	'.java': 'java',
	'.c': 'c',
	'.cpp': 'cpp',
	'.cc': 'cpp',
	'.h': 'c',
	'.hpp': 'cpp',
	'.cs': 'csharp',
	'.css': 'css',
	'.scss': 'scss',
	'.html': 'html',
	'.json': 'json',
	'.yaml': 'yaml',
	'.yml': 'yaml',
	'.md': 'markdown',
	'.sh': 'bash',
	'.zsh': 'bash',
	'.sql': 'sql',
};

export function inferCodeFenceLanguage(resource: URI, explicitLanguageId?: string): string {
	if (explicitLanguageId && explicitLanguageId !== 'plaintext') {
		return explicitLanguageId;
	}
	const ext = extname(resource).toLowerCase();
	return EXT_TO_LANG[ext] ?? '';
}

export function formatLineRangeRef(relPath: string, startLine: number, endLine: number): string {
	const s = Math.max(1, Math.floor(startLine));
	const e = Math.max(s, Math.floor(endLine));
	return s === e ? `${relPath}:${s}` : `${relPath}:${s}-${e}`;
}

/**
 * Formats cross-file review notes into structured Markdown with `file:start-end` references
 * and fenced code blocks suitable for native Chat attachments or Webview/PTY clipboard paste.
 */
export function formatReviewBasketMarkdown(notes: readonly IAdeReviewAnnotation[]): string {
	if (notes.length === 0) {
		return '';
	}
	const grouped = new Map<string, IAdeReviewAnnotation[]>();
	for (const item of notes) {
		const key = item.relativePath || basename(item.resource);
		let bucket = grouped.get(key);
		if (!bucket) {
			bucket = [];
			grouped.set(key, bucket);
		}
		bucket.push(item);
	}

	const fileCount = grouped.size;
	const lines: string[] = [
		`## Diff Review Notes (${notes.length} ${notes.length === 1 ? 'note' : 'notes'} across ${fileCount} ${fileCount === 1 ? 'file' : 'files'})`,
		'',
	];

	for (const [filePath, fileNotes] of grouped) {
		const sorted = [...fileNotes].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
		for (const item of sorted) {
			const loc = formatLineRangeRef(filePath, item.startLine, item.endLine);
			lines.push(`### \`${loc}\``);
			if (item.codeSnippet && item.codeSnippet.trim().length > 0) {
				const lang = inferCodeFenceLanguage(item.resource, item.languageId);
				lines.push(`\`\`\`${lang}`);
				lines.push(item.codeSnippet.replace(/\r\n/g, '\n').trimEnd());
				lines.push('```');
			}
			lines.push(item.note.trim());
			lines.push('');
		}
	}

	return lines.join('\n').trimEnd();
}

export class AdeDiffReviewBasketService extends Disposable implements IAdeDiffReviewBasketService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private readonly notes: IAdeReviewAnnotation[] = [];
	private nextSeq = 1;

	private readonly contextDropService: IAdeContextDropService | undefined;
	private readonly clipboardService: IClipboardService | undefined;
	private readonly notificationService: INotificationService | undefined;

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const tryGet = <T>(id: Parameters<ServicesAccessor['get']>[0]): T | undefined => instantiationService.invokeFunction(accessor => {
			try { return accessor.get(id) as T; } catch { return undefined; }
		});
		this.contextDropService = tryGet<IAdeContextDropService>(IAdeContextDropService);
		this.clipboardService = tryGet<IClipboardService>(IClipboardService);
		this.notificationService = tryGet<INotificationService>(INotificationService);
	}

	getNotes(): readonly IAdeReviewAnnotation[] {
		return [...this.notes];
	}

	getSummary(): IAdeReviewBasketSummary {
		const files = new Set<string>();
		for (const item of this.notes) {
			files.add(item.relativePath || item.resource.toString());
		}
		return {
			noteCount: this.notes.length,
			fileCount: files.size,
		};
	}

	addNote(input: IAdeAddReviewNoteInput): IAdeReviewAnnotation {
		const startLine = Math.max(1, Math.floor(input.startLine));
		const endLine = Math.max(startLine, Math.floor(input.endLine ?? startLine));
		const annotation: IAdeReviewAnnotation = {
			id: `review-note-${Date.now()}-${this.nextSeq++}`,
			resource: input.resource,
			relativePath: input.relativePath || basename(input.resource),
			startLine,
			endLine,
			note: input.note.trim(),
			codeSnippet: input.codeSnippet,
			languageId: input.languageId,
			createdAt: Date.now(),
		};
		this.notes.push(annotation);
		this._onDidChange.fire();
		return annotation;
	}

	removeNote(id: string): boolean {
		const idx = this.notes.findIndex(n => n.id === id);
		if (idx < 0) {
			return false;
		}
		this.notes.splice(idx, 1);
		this._onDidChange.fire();
		return true;
	}

	clear(): void {
		if (this.notes.length === 0) {
			return;
		}
		this.notes.length = 0;
		this._onDidChange.fire();
	}

	formatMarkdown(): string {
		return formatReviewBasketMarkdown(this.notes);
	}

	async deliverToChat(clearAfterSend = true): Promise<IAdeContextDropResult | undefined> {
		if (this.notes.length === 0) {
			return undefined;
		}
		const summary = this.getSummary();
		const markdown = this.formatMarkdown();
		const title = localize(
			'adeDiffReviewBasketPayloadTitle',
			"Review Basket ({0} notes across {1} files)",
			summary.noteCount,
			summary.fileCount,
		);

		let result: IAdeContextDropResult;
		if (this.contextDropService) {
			result = await this.contextDropService.deliverContext({
				kind: 'diffNotes',
				title,
				markdown,
			});
		} else {
			await this.clipboardService?.writeText(markdown);
			const message = localize('adeReviewBasketCopiedFallback', "Copied {0} to clipboard", title);
			this.notificationService?.status(`$(clippy) ${message}`, { hideAfter: 3200 });
			result = { target: 'clipboard', delivered: true, message };
		}

		if (clearAfterSend && result.delivered) {
			this.clear();
		}
		return result;
	}
}

function resolveActiveCodeEditor(editorService: IEditorService): ICodeEditor | undefined {
	const pane = editorService.activeEditorPane;
	if (pane instanceof MultiDiffEditor) {
		const ctrl = pane.getControl();
		if (isCodeEditor(ctrl)) {
			return ctrl;
		}
		if (isDiffEditor(ctrl)) {
			return ctrl.getModifiedEditor();
		}
	}
	const activeControl = editorService.activeTextEditorControl;
	if (isCodeEditor(activeControl)) {
		return activeControl;
	}
	if (isDiffEditor(activeControl)) {
		return activeControl.getModifiedEditor();
	}
	return undefined;
}

export class AdeDiffReviewBasketContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeDiffReviewBasket';

	private readonly statusBarEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());

	constructor(
		@IAdeDiffReviewBasketService private readonly basketService: IAdeDiffReviewBasketService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
	) {
		super();
		this._register(this.basketService.onDidChange(() => this.updateStatusBar()));
		this.updateStatusBar();
	}

	private updateStatusBar(): void {
		const summary = this.basketService.getSummary();
		if (summary.noteCount === 0) {
			this.statusBarEntry.clear();
			return;
		}
		const text = `$(comment-discussion) ${localize('adeReviewBasketBadge', "Review Basket ({0} · {1}f)", summary.noteCount, summary.fileCount)}`;
		const shortcutLabel = isMacintosh ? '⌘⇧⌥Enter' : 'Ctrl+Shift+Alt+Enter';
		const tooltip = localize(
			'adeReviewBasketTooltip',
			"{0} review notes across {1} files — click to manage or send ({2})",
			summary.noteCount,
			summary.fileCount,
			shortcutLabel,
		);
		const entry = {
			name: localize('adeReviewBasketStatusName', "Diff Review Basket"),
			text,
			ariaLabel: tooltip,
			tooltip,
			command: ADE_MANAGE_DIFF_REVIEW_BASKET_COMMAND_ID,
		};
		if (this.statusBarEntry.value) {
			this.statusBarEntry.value.update(entry);
		} else {
			this.statusBarEntry.value = this.statusbarService.addEntry(
				entry,
				'aexus.ade.diffReviewBasket',
				StatusbarAlignment.RIGHT,
				95,
			);
		}
	}
}

let reviewBasketActionsRegistered = false;

export function registerAdeDiffReviewBasketActions(): void {
	if (reviewBasketActionsRegistered) {
		return;
	}
	reviewBasketActionsRegistered = true;

	registerAction2(class AddDiffReviewNoteAction extends Action2 {
		constructor() {
			super({
				id: ADE_ADD_DIFF_REVIEW_NOTE_COMMAND_ID,
				title: localize2('adeAddDiffReviewNote', "Aexus: Add Line/Range Note to Review Basket"),
				icon: Codicon.commentDiscussion,
				f1: true,
				keybinding: {
					weight: KeybindingWeight.WorkbenchContrib,
					primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyMod.Alt | KeyCode.KeyC,
					when: EditorContextKeys.editorTextFocus,
				},
				menu: [
					{
						id: MenuId.EditorContext,
						group: '9_cutcopypaste',
						order: 20,
						when: EditorContextKeys.editorTextFocus,
					},
					{
						id: MenuId.EditorLineNumberContext,
						group: '1_review',
						order: 1,
					},
				],
			});
		}

		async run(accessor: ServicesAccessor, lineNumberArg?: number | { readonly lineNumber?: number }): Promise<void> {
			const editorService = accessor.get(IEditorService);
			const quickInputService = accessor.get(IQuickInputService);
			const basketService = accessor.get(IAdeDiffReviewBasketService);
			const notificationService = accessor.get(INotificationService);
			let adeProjects: IAdeProjectsService | undefined;
			try { adeProjects = accessor.get(IAdeProjectsService); } catch { adeProjects = undefined; }

			const editor = resolveActiveCodeEditor(editorService);
			const model = editor?.getModel();
			if (!editor || !model) {
				notificationService.info(localize('adeReviewNoteNoEditor', "Open a file or diff editor to add a review note."));
				return;
			}

			const selection = editor.getSelection();
			const explicitLine = typeof lineNumberArg === 'number'
				? lineNumberArg
				: (lineNumberArg && typeof lineNumberArg.lineNumber === 'number' ? lineNumberArg.lineNumber : undefined);
			const startLine = typeof explicitLine === 'number' && explicitLine > 0
				? explicitLine
				: (selection?.startLineNumber ?? 1);
			const endLine = typeof explicitLine === 'number' && explicitLine > 0
				? explicitLine
				: (selection?.endLineNumber ?? startLine);

			const projectUri = adeProjects?.selectedProject?.uri;
			const resource = model.uri;
			const languageId = model.getLanguageId();
			const rel = (projectUri ? relativePath(projectUri, resource) : undefined) ?? basename(resource);
			// Snapshot snippet & clamped range BEFORE awaiting QuickInput so model disposal/refresh cannot crash
			const clampedEnd = Math.min(model.getLineCount(), Math.max(startLine, endLine));
			const clampedStart = Math.min(clampedEnd, Math.max(1, startLine));
			const maxSnippetEnd = Math.min(clampedEnd, clampedStart + 30);
			const snippetLines: string[] = [];
			for (let ln = clampedStart; ln <= maxSnippetEnd; ln++) {
				snippetLines.push(model.getLineContent(ln));
			}
			const codeSnippet = snippetLines.join('\n');
			const loc = formatLineRangeRef(rel, clampedStart, clampedEnd);

			const note = await quickInputService.input({
				title: localize('adeAddReviewNoteTitle', "Add Review Note — {0}", loc),
				placeHolder: localize('adeAddReviewNotePlaceholder', "Describe what should change or be checked on these lines..."),
				ignoreFocusLost: true,
			});
			if (!note?.trim()) {
				return;
			}

			basketService.addNote({
				resource,
				relativePath: rel,
				startLine: clampedStart,
				endLine: clampedEnd,
				note: note.trim(),
				codeSnippet,
				languageId,
			});

			const summary = basketService.getSummary();
			notificationService.status(
				`$(comment-discussion) ${localize('adeReviewNoteAdded', "Added review note ({0} notes across {1} files)", summary.noteCount, summary.fileCount)}`,
				{ hideAfter: 2600 },
			);
		}
	});

	registerAction2(class SendDiffReviewBasketAction extends Action2 {
		constructor() {
			super({
				id: ADE_SEND_DIFF_REVIEW_BASKET_COMMAND_ID,
				title: localize2('adeSendDiffReviewBasket', "Aexus: Send Review Basket to Chat"),
				icon: Codicon.send,
				f1: true,
				keybinding: {
					weight: KeybindingWeight.WorkbenchContrib,
					primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyMod.Alt | KeyCode.Enter,
				},
			});
		}

		async run(accessor: ServicesAccessor): Promise<void> {
			const basketService = accessor.get(IAdeDiffReviewBasketService);
			const notificationService = accessor.get(INotificationService);
			const result = await basketService.deliverToChat(true);
			if (!result) {
				notificationService.info(localize('adeReviewBasketEmpty', "Review Basket is empty. Add notes with Cmd+Shift+Alt+C."));
			}
		}
	});

	registerAction2(class ManageDiffReviewBasketAction extends Action2 {
		constructor() {
			super({
				id: ADE_MANAGE_DIFF_REVIEW_BASKET_COMMAND_ID,
				title: localize2('adeManageDiffReviewBasket', "Aexus: Manage Diff Review Basket"),
				f1: true,
			});
		}

		async run(accessor: ServicesAccessor): Promise<void> {
			const basketService = accessor.get(IAdeDiffReviewBasketService);
			const quickInputService = accessor.get(IQuickInputService);
			const notes = basketService.getNotes();
			if (notes.length === 0) {
				return;
			}
			interface BasketPick extends IQuickPickItem {
				readonly action: 'send' | 'clear' | 'remove';
				readonly noteId?: string;
			}
			const picks: BasketPick[] = [
				{
					label: `$(send) ${localize('adeBasketSendAll', "Send All ({0} notes) to Chat / Copy", notes.length)}`,
					action: 'send',
				},
				{
					label: `$(trash) ${localize('adeBasketClearAll', "Clear Review Basket")}`,
					action: 'clear',
				},
				...notes.map(n => ({
					label: `$(comment) ${formatLineRangeRef(n.relativePath, n.startLine, n.endLine)}`,
					description: n.note,
					detail: localize('adeBasketClickToRemove', "Select to remove this note"),
					action: 'remove' as const,
					noteId: n.id,
				})),
			];
			const chosen = await quickInputService.pick(picks, {
				title: localize('adeBasketManageTitle', "Diff Review Basket"),
				placeHolder: localize('adeBasketManagePlaceholder', "Send all notes to Chat, clear basket, or remove a note"),
			});
			if (!chosen) {
				return;
			}
			if (chosen.action === 'send') {
				await basketService.deliverToChat(true);
			} else if (chosen.action === 'clear') {
				basketService.clear();
			} else if (chosen.action === 'remove' && chosen.noteId) {
				basketService.removeNote(chosen.noteId);
			}
		}
	});

	registerAction2(class ClearDiffReviewBasketAction extends Action2 {
		constructor() {
			super({
				id: ADE_CLEAR_DIFF_REVIEW_BASKET_COMMAND_ID,
				title: localize2('adeClearDiffReviewBasket', "Aexus: Clear Diff Review Basket"),
				f1: true,
			});
		}

		run(accessor: ServicesAccessor): void {
			accessor.get(IAdeDiffReviewBasketService).clear();
		}
	});
}
