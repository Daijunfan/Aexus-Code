/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';
import {
	AexusGlassSelect,
	AexusModelVendorGroup,
	buildModelGlassSelectItem,
	IAexusGlassSelectItem,
	IAexusGlassSelectOptions,
} from '../../../browser/aexusGlassSelect.js';
import { adeBi } from '../common/adeLocalization.js';
import { renderAdeEngineFallbackSvg } from './adeUiGlyphs.js';

export type AdeModelVendorGroup = AexusModelVendorGroup;
export type IAdeGlassSelectItem = IAexusGlassSelectItem;
export type IAdeGlassSelectOptions = IAexusGlassSelectOptions;

export { buildModelGlassSelectItem };

/**
 * ADE-localized wrapper over shared `AexusGlassSelect` (`src/vs/workbench/browser/aexusGlassSelect.ts`).
 * Supplies bilingual ADE placeholder strings and ADE engine fallback SVG icons while keeping all
 * existing ADE callers working seamlessly.
 */
export class AdeGlassSelect extends AexusGlassSelect {
	constructor(options: IAdeGlassSelectOptions) {
		super({
			...options,
			placeholder: options.placeholder ?? adeBi(localize('adeGlassSelectPlaceholder', "Select..."), '请选择…'),
			searchPlaceholder: options.searchPlaceholder ?? adeBi(localize('adeGlassSelectSearchPh', "Filter options..."), '搜索筛选项…'),
			clearSearchLabel: options.clearSearchLabel ?? adeBi(localize('adeGlassSelectClearSearch', "Clear filter"), '清空筛选'),
			noMatchesLabel: options.noMatchesLabel ?? adeBi(localize('adeGlassSelectNoMatches', "No matching options"), '无匹配选项'),
			renderEngineFallbackIcon: options.renderEngineFallbackIcon ?? renderAdeEngineFallbackSvg,
		});
	}
}
