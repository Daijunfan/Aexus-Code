/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { editorBackground } from '../../../../platform/theme/common/colorRegistry.js';
import { registerThemingParticipant } from '../../../../platform/theme/common/themeService.js';
import { CONNECTED_EDITOR_TABS_SELECTOR } from '../../../browser/parts/editor/editor.js';
import { EDITOR_GROUP_HEADER_CONNECTED_TABS_BACKGROUND, EDITOR_GROUP_HEADER_TABS_BACKGROUND, MODERN_EDITOR_TAB_HOVER_BACKGROUND } from '../../../common/theme.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { getWindow } from '../../../../base/browser/dom.js';
import './media/connectedEditorTabs.css';

const connectedTabsSelector = `.monaco-workbench.modern-ui-tabs${CONNECTED_EDITOR_TABS_SELECTOR}`;
const connectedEditorTabsSelector = `${connectedTabsSelector}.modern-ui`;

function hashHue(seed: string): number {
	let h = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		h ^= seed.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return Math.abs(h) % 360;
}

registerThemingParticipant((theme, collector) => {
	const background = theme.getColor(editorBackground);
	if (background) {
		collector.addRule(`${connectedTabsSelector} { --modern-ui-connected-tab-surface: ${background}; }`);
	}

	const defaultStripColor = theme.getColor(EDITOR_GROUP_HEADER_TABS_BACKGROUND) ?? background;
	const defaultStripBackground = background && defaultStripColor ? defaultStripColor.makeOpaque(background) : defaultStripColor;
	if (defaultStripBackground) {
		collector.addRule(`${connectedTabsSelector} { --modern-ui-connected-tab-strip-background: ${defaultStripBackground}; }`);
	}

	const hoverBackground = theme.getColor(MODERN_EDITOR_TAB_HOVER_BACKGROUND);
	if (defaultStripBackground && hoverBackground) {
		// Flatten against the strip, not the document, so the action mask and pill paint one surface.
		collector.addRule(`${connectedTabsSelector} { --modern-ui-connected-tab-upper-hover-background: ${hoverBackground.makeOpaque(defaultStripBackground)}; }`);
	}

	const editorStripColor = theme.getColor(EDITOR_GROUP_HEADER_CONNECTED_TABS_BACKGROUND) ?? defaultStripColor;
	const editorStripBackground = background && editorStripColor ? editorStripColor.makeOpaque(background) : editorStripColor;
	if (editorStripBackground) {
		collector.addRule(`${connectedEditorTabsSelector} { --modern-ui-connected-tab-strip-background: ${editorStripBackground}; }`);
	}
	if (editorStripBackground && hoverBackground) {
		collector.addRule(`${connectedEditorTabsSelector} { --modern-ui-connected-tab-upper-hover-background: ${hoverBackground.makeOpaque(editorStripBackground)}; }`);
	}

	// 2px host/worktree accent strip & mini OS/cloud indicator on aexus-ssh:// and worktree editor tabs
	collector.addRule(`
		.monaco-workbench .part.editor .tabs-container > .tab[data-aexus-tab-accent] {
			position: relative;
		}
		.monaco-workbench .part.editor .tabs-container > .tab[data-aexus-tab-accent]::before {
			content: '';
			position: absolute;
			left: 6px;
			right: 6px;
			top: 0;
			height: 2px;
			border-radius: 0 0 2px 2px;
			background: var(--aexus-tab-accent-color, var(--vscode-focusBorder));
			pointer-events: none;
			z-index: 2;
		}
		.monaco-workbench .part.editor .tabs-container > .tab[data-aexus-tab-kind="ssh"] .tab-label::before {
			content: '\\eb3a';
			font-family: 'codicon';
			font-size: 11px;
			margin-right: 4px;
			color: var(--aexus-tab-accent-color, var(--vscode-focusBorder));
			vertical-align: middle;
		}
		.monaco-workbench .part.editor .tabs-container > .tab[data-aexus-tab-kind="worktree"] .tab-label::before {
			content: '\\ea68';
			font-family: 'codicon';
			font-size: 11px;
			margin-right: 4px;
			color: var(--aexus-tab-accent-color, var(--vscode-focusBorder));
			vertical-align: middle;
		}
	`);
});

class AexusTabOriginAccentContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.aexusTabOriginAccent';

	constructor(
		@IEditorService private readonly editorService: IEditorService,
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
	) {
		super();
		const scheduleSync = () => {
			queueMicrotask(() => {
				if (!this._store.isDisposed) {
					this.syncTabAccents();
				}
			});
		};
		this._register(this.editorService.onDidEditorsChange(scheduleSync));
		this._register(this.editorService.onDidActiveEditorChange(scheduleSync));
		scheduleSync();
	}

	private syncTabAccents(): void {
		const win = getWindow(undefined);
		const doc = win?.document;
		if (!doc) {
			return;
		}
		const tabMetaByName = new Map<string, { kind: 'ssh' | 'worktree'; color: string }>();
		for (const group of this.editorGroupsService.groups) {
			for (const editor of group.editors) {
				const uri = editor.resource;
				if (!uri) {
					continue;
				}
				if (uri.scheme === AEXUS_SSH_SCHEME && uri.authority) {
					const hue = hashHue(`ssh:${uri.authority.toLowerCase()}`);
					tabMetaByName.set(editor.getName(), { kind: 'ssh', color: `hsl(${hue} 78% 58%)` });
				} else if (uri.path.includes('/.worktrees/') || uri.path.includes('/worktrees/') || uri.path.includes('-wt-')) {
					const wtMatch = uri.path.match(/\/(?:\.?worktrees|[^/]*-wt-[^/]+)\/([^/]+)/);
					const seed = wtMatch?.[1] ?? uri.path;
					const hue = hashHue(`wt:${seed}`);
					tabMetaByName.set(editor.getName(), { kind: 'worktree', color: `hsl(${hue} 72% 55%)` });
				}
			}
		}
		const tabs = doc.querySelectorAll<HTMLElement>('.part.editor .tabs-container > .tab');
		for (const tab of tabs) {
			const labelText = tab.querySelector('.label-name')?.textContent?.trim() ?? '';
			const meta = labelText ? tabMetaByName.get(labelText) : undefined;
			if (meta) {
				tab.setAttribute('data-aexus-tab-accent', 'true');
				tab.setAttribute('data-aexus-tab-kind', meta.kind);
				tab.style.setProperty('--aexus-tab-accent-color', meta.color);
			} else if (tab.hasAttribute('data-aexus-tab-accent')) {
				tab.removeAttribute('data-aexus-tab-accent');
				tab.removeAttribute('data-aexus-tab-kind');
				tab.style.removeProperty('--aexus-tab-accent-color');
			}
		}
	}
}

registerWorkbenchContribution2(AexusTabOriginAccentContribution.ID, AexusTabOriginAccentContribution, WorkbenchPhase.AfterRestored);
