/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ADE_REGISTERED_ENGINES } from '../../../../platform/ade/common/adeModels.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { GroupIdentifier } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService, GroupsOrder, IEditorGroup, preferredSideBySideGroupDirection } from './editorGroupsService.js';
import { ACTIVE_GROUP, ACTIVE_GROUP_TYPE, AUX_WINDOW_GROUP, MODAL_GROUP, SIDE_GROUP, SIDE_GROUP_TYPE } from './editorService.js';

/**
 * A way to address editor groups through a column based system
 * where `0` is the first column. Will fallback to `SIDE_GROUP`
 * in case the column is invalid.
 */
export type EditorGroupColumn = number;

const AGENT_SESSION_EDITOR_TYPE_IDS = new Set<string>([
	'workbench.input.adeRemote',
	'workbench.input.adeExtensionWebview',
	'workbench.editor.chatSession',
]);

const AGENT_SESSION_WEBVIEW_VIEW_TYPES = new Set<string>([
	'mainThreadWebview-claudeVSCodePanel',
	'chatgpt.conversationEditor',
	'mainThreadWebview-piAgent.session',
	'mainThreadWebview-kilo-code.new.TabPanel',
	'mainThreadWebview-opencode-ui.panel',
	'mainThreadWebview-opencode-ui.session',
]);

const AGENT_SESSION_URI_SCHEMES = new Set<string>([
	'openai-codex',
	'aexus-agent',
	'aexus-native',
	...ADE_REGISTERED_ENGINES.map(engine => `aexus-${engine}`),
]);

export function isAgentSessionEditorInput(editor: EditorInput | null | undefined): boolean {
	if (!editor) {
		return false;
	}
	if (AGENT_SESSION_EDITOR_TYPE_IDS.has(editor.typeId)) {
		return true;
	}
	const viewType = (editor as { readonly viewType?: string }).viewType;
	if (typeof viewType === 'string' && AGENT_SESSION_WEBVIEW_VIEW_TYPES.has(viewType)) {
		return true;
	}
	if ((editor as { readonly agentSessionResource?: unknown }).agentSessionResource) {
		return true;
	}
	const scheme = editor.resource?.scheme;
	return Boolean(scheme && AGENT_SESSION_URI_SCHEMES.has(scheme));
}

function isPageHiddenGroup(group: IEditorGroup | undefined): boolean {
	return Boolean((group as { readonly pageHidden?: boolean } | undefined)?.pageHidden);
}

function visibleGroupsInAppearanceOrder(editorGroupService: IEditorGroupsService): { readonly visible: readonly IEditorGroup[]; readonly all: readonly IEditorGroup[]; readonly hasHiddenPages: boolean } {
	const allGlobal = editorGroupService.getGroups(GroupsOrder.GRID_APPEARANCE);
	const activeWindowId = editorGroupService.activeGroup?.windowId;
	const sameWindowAll = typeof activeWindowId === 'number'
		? allGlobal.filter(group => group.windowId === activeWindowId)
		: allGlobal;
	const sameWindowPool = sameWindowAll.length > 0 ? sameWindowAll : allGlobal;
	const visible = sameWindowPool.filter(group => !isPageHiddenGroup(group));
	const hasHiddenPages = allGlobal.some(group => isPageHiddenGroup(group));
	return { visible: visible.length > 0 ? visible : sameWindowPool, all: allGlobal, hasHiddenPages };
}

/**
 * Resolves the target editor group for extension-originated file/diff/webview opens
 * when the active visible group holds a coding-agent conversation:
 * - Pins the active conversation tab so preview opens can never replace it.
 * - Reuses an existing unlocked visible non-session split on the same window & active page if present.
 * - Otherwise returns `activeGroup.id` so files/outputs open as full-width tabs right beside the
 *   pinned conversation instead of forcing cramped 50/50 splits.
 */
export function resolveAgentSessionExtensionTargetGroup(editorGroupService: IEditorGroupsService, allowPinnedInActiveGroup = false): GroupIdentifier | undefined {
	const activeGroup = editorGroupService.activeGroup;
	if (!activeGroup || isPageHiddenGroup(activeGroup)) {
		return undefined;
	}
	const activeIsSession = isAgentSessionEditorInput(activeGroup.activeEditor);
	const hasPinnedSession = allowPinnedInActiveGroup && activeGroup.editors.some(ed => isAgentSessionEditorInput(ed) && activeGroup.isPinned(ed));
	if (!activeIsSession && !hasPinnedSession) {
		return undefined;
	}
	if (activeIsSession) {
		try {
			activeGroup.pinEditor(activeGroup.activeEditor!);
		} catch {
			// Ignore if active editor is already disposed or not pinnable
		}
	}
	const { visible } = visibleGroupsInAppearanceOrder(editorGroupService);
	const existingCodeGroup = visible.find(g =>
		g !== activeGroup
		&& g.windowId === activeGroup.windowId
		&& !g.isLocked
		&& (!g.activeEditor || !isAgentSessionEditorInput(g.activeEditor)),
	);
	return existingCodeGroup ? existingCodeGroup.id : activeGroup.id;
}

export function resolveSyntheticHiddenColumnFallback(editorGroupService: IEditorGroupsService): GroupIdentifier | undefined {
	const activeGroup = editorGroupService.activeGroup;
	if (!activeGroup || isPageHiddenGroup(activeGroup)) {
		return undefined;
	}
	const { visible } = visibleGroupsInAppearanceOrder(editorGroupService);
	const existingCodeGroup = visible.find(g =>
		g !== activeGroup
		&& g.windowId === activeGroup.windowId
		&& !g.isLocked
		&& (!g.activeEditor || !isAgentSessionEditorInput(g.activeEditor)),
	);
	return existingCodeGroup ? existingCodeGroup.id : activeGroup.id;
}

export function columnToEditorGroup(editorGroupService: IEditorGroupsService, configurationService: IConfigurationService, column = ACTIVE_GROUP): GroupIdentifier | ACTIVE_GROUP_TYPE | SIDE_GROUP_TYPE {
	if (column === AUX_WINDOW_GROUP || column === MODAL_GROUP) {
		return column; // return early for explicit aux/modal targets
	}

	if (column === SIDE_GROUP) {
		const agentTarget = resolveAgentSessionExtensionTargetGroup(editorGroupService, true);
		return agentTarget ?? SIDE_GROUP;
	}

	if (column === ACTIVE_GROUP) {
		const activeGroup = editorGroupService.activeGroup;
		if (activeGroup && !isPageHiddenGroup(activeGroup) && isAgentSessionEditorInput(activeGroup.activeEditor)) {
			try {
				activeGroup.pinEditor(activeGroup.activeEditor!);
			} catch {
				// Ignore
			}
			if (activeGroup.isLocked) {
				return activeGroup.id;
			}
		}
		return ACTIVE_GROUP;
	}

	const { visible, hasHiddenPages } = visibleGroupsInAppearanceOrder(editorGroupService);
	let groupInColumn = visible[column];

	if (groupInColumn) {
		if (isAgentSessionEditorInput(groupInColumn.activeEditor)) {
			try {
				groupInColumn.pinEditor(groupInColumn.activeEditor!);
			} catch {
				// Ignore
			}
		}
		return groupInColumn.id;
	}

	// If an extension requests an out-of-range column (e.g. ViewColumn.Two or a hidden page's
	// viewColumn) while an agent session is active or pinned in the active group, open as a full-width
	// tab beside the pinned session (or reuse an existing unlocked code split on the same window/page).
	const agentTarget = resolveAgentSessionExtensionTargetGroup(editorGroupService, true);
	if (agentTarget !== undefined) {
		return agentTarget;
	}

	// When hidden pages exist and an extension passes back a synthetic hidden-page column (>= visible.length),
	// never spawn a cramped split: reuse an unlocked same-window visible non-session split if present,
	// otherwise stay in activeGroup.id.
	if (hasHiddenPages) {
		return resolveSyntheticHiddenColumnFallback(editorGroupService) ?? SIDE_GROUP;
	}

	// If a column is asked for that does not exist, we create up to 9 columns in accordance
	// to what `ViewColumn` provides and otherwise fallback to `SIDE_GROUP`.

	if (column < 9) {
		for (let i = 0; i <= column; i++) {
			const editorGroups = visibleGroupsInAppearanceOrder(editorGroupService).visible;
			if (!editorGroups[i]) {
				editorGroupService.addGroup(editorGroups[i - 1], preferredSideBySideGroupDirection(configurationService));
			}
		}

		groupInColumn = visibleGroupsInAppearanceOrder(editorGroupService).visible[column];
	}

	return groupInColumn?.id ?? SIDE_GROUP; // finally open to the side when group not found
}

export function editorGroupToColumn(editorGroupService: IEditorGroupsService, editorGroup: IEditorGroup | GroupIdentifier): EditorGroupColumn {
	const group = (typeof editorGroup === 'number') ? editorGroupService.getGroup(editorGroup) : editorGroup;
	const target = group ?? editorGroupService.activeGroup;
	const all = editorGroupService.getGroups(GroupsOrder.GRID_APPEARANCE);
	const allVisible = all.filter(candidate => !isPageHiddenGroup(candidate));
	if (allVisible.length === 0 || allVisible.length === all.length) {
		return all.indexOf(target);
	}

	const visibleIndex = allVisible.indexOf(target);
	if (visibleIndex >= 0) {
		return visibleIndex;
	}

	// Assign pageHidden groups non-colliding columns strictly after all visible groups so
	// no hidden page ever shares ViewColumn.One (0) with the active page (while keeping
	// multi-window viewColumns stable on auxiliary window focus).
	const hiddenGroups = all.filter(candidate => isPageHiddenGroup(candidate));
	const hiddenIndex = hiddenGroups.indexOf(target);
	if (hiddenIndex >= 0) {
		return allVisible.length + hiddenIndex;
	}

	return all.indexOf(target);
}
