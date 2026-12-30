/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { GroupIdentifier } from '../../../common/editor.js';
import { IEditorGroupsService, GroupsOrder, IEditorGroup, preferredSideBySideGroupDirection } from './editorGroupsService.js';
import { ACTIVE_GROUP, ACTIVE_GROUP_TYPE, AUX_WINDOW_GROUP, MODAL_GROUP, SIDE_GROUP, SIDE_GROUP_TYPE } from './editorService.js';

/**
 * A way to address editor groups through a column based system
 * where `0` is the first column. Will fallback to `SIDE_GROUP`
 * in case the column is invalid.
 */
export type EditorGroupColumn = number;

function isPageHiddenGroup(group: IEditorGroup | undefined): boolean {
	return Boolean((group as { readonly pageHidden?: boolean } | undefined)?.pageHidden);
}

function visibleGroupsInAppearanceOrder(editorGroupService: IEditorGroupsService): { readonly visible: readonly IEditorGroup[]; readonly all: readonly IEditorGroup[] } {
	const all = editorGroupService.getGroups(GroupsOrder.GRID_APPEARANCE);
	const visible = all.filter(group => !isPageHiddenGroup(group));
	return { visible: visible.length > 0 ? visible : all, all };
}

export function columnToEditorGroup(editorGroupService: IEditorGroupsService, configurationService: IConfigurationService, column = ACTIVE_GROUP): GroupIdentifier | ACTIVE_GROUP_TYPE | SIDE_GROUP_TYPE {
	if (column === ACTIVE_GROUP || column === SIDE_GROUP || column === AUX_WINDOW_GROUP || column === MODAL_GROUP) {
		return column; // return early for when column is well known
	}

	const { visible, all } = visibleGroupsInAppearanceOrder(editorGroupService);
	const hasHiddenPages = visible.length < all.length;
	let groupInColumn = visible[column];

	// When hidden pages exist, never loop to create multiple empty intermediate columns
	// (e.g. an extension scanning tabGroups.all and passing a hidden page's viewColumn).
	// Returning SIDE_GROUP cleanly creates or reuses a single side split inside the active page.
	if (!groupInColumn && hasHiddenPages) {
		return SIDE_GROUP;
	}

	// If a column is asked for that does not exist, we create up to 9 columns in accordance
	// to what `ViewColumn` provides and otherwise fallback to `SIDE_GROUP`.

	if (!groupInColumn && column < 9) {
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
	const { visible, all } = visibleGroupsInAppearanceOrder(editorGroupService);
	const visibleIndex = visible.indexOf(target);
	if (visibleIndex >= 0) {
		return visibleIndex;
	}

	// Assign pageHidden groups non-colliding columns strictly after visible groups so
	// no hidden page ever shares ViewColumn.One (0) with the active page.
	const hiddenGroups = all.filter(candidate => isPageHiddenGroup(candidate));
	const hiddenIndex = hiddenGroups.indexOf(target);
	if (hiddenIndex >= 0) {
		return visible.length + hiddenIndex;
	}

	return all.indexOf(target);
}
