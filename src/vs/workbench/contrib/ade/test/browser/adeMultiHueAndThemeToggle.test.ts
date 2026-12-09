/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ConfigurationTarget } from '../../../../../platform/configuration/common/configuration.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import { ColorScheme } from '../../../../../platform/theme/common/theme.js';
import {
	AEXUS_DEFAULT_DARK_THEME,
	AEXUS_DEFAULT_LIGHT_THEME,
	computeNextAexusColorTheme,
	createAexusThemeToggleIconSvg,
	IAexusThemeToggleMemory,
	toggleAexusColorTheme,
} from '../../../../browser/parts/titlebar/aexusThemeToggle.js';

suite('Titlebar Light/Dark Theme Toggle', () => {
	const store = new DisposableStore();
	teardown(() => store.clear());
	ensureNoDisposablesAreLeakedInTestSuite();

	test('Light <-> Dark theme toggle remembers last-used dark/light themes, writes USER config, and renders Sun/Moon icons', async () => {
		const storage = store.add(new InMemoryStorageService());
		const memory: IAexusThemeToggleMemory = {};

		// First toggle from custom dark theme -> defaults to Default Light Modern
		const d1 = computeNextAexusColorTheme(ColorScheme.DARK, 'Aexus Obsidian Dark', storage, memory);
		assert.strictEqual(d1.targetKind, 'light');
		assert.strictEqual(d1.nextTheme, AEXUS_DEFAULT_LIGHT_THEME);

		// Toggle back from custom light theme -> restores remembered dark theme
		const d2 = computeNextAexusColorTheme(ColorScheme.LIGHT, 'Solarized Light', storage, memory);
		assert.strictEqual(d2.targetKind, 'dark');
		assert.strictEqual(d2.nextTheme, 'Aexus Obsidian Dark');

		// Toggle again from dark -> restores Solarized Light
		const d3 = computeNextAexusColorTheme(ColorScheme.DARK, 'Aexus Obsidian Dark', storage, memory);
		assert.strictEqual(d3.targetKind, 'light');
		assert.strictEqual(d3.nextTheme, 'Solarized Light');

		// toggleAexusColorTheme updates workbench.colorTheme with ConfigurationTarget.USER
		let activeScheme = ColorScheme.LIGHT;
		let configuredTheme = AEXUS_DEFAULT_LIGHT_THEME;
		const updates: { key: string; value: unknown; target: ConfigurationTarget }[] = [];
		const res = await toggleAexusColorTheme(
			{ getColorTheme: () => ({ type: activeScheme } as ReturnType<Parameters<typeof toggleAexusColorTheme>[0]['getColorTheme']>) },
			{
				getValue: <T>() => configuredTheme as unknown as T,
				updateValue: (async (key: string, value: unknown, target?: ConfigurationTarget) => {
					updates.push({ key, value, target: target ?? ConfigurationTarget.USER });
					configuredTheme = String(value);
					activeScheme = configuredTheme.includes('Light') ? ColorScheme.LIGHT : ColorScheme.DARK;
				}) as Parameters<typeof toggleAexusColorTheme>[1]['updateValue'],
			},
			undefined,
			{},
		);
		assert.strictEqual(res.nextTheme, AEXUS_DEFAULT_DARK_THEME);
		assert.strictEqual(updates.length, 1);
		assert.strictEqual(updates[0].key, 'workbench.colorTheme');
		assert.strictEqual(updates[0].value, AEXUS_DEFAULT_DARK_THEME);
		assert.strictEqual(updates[0].target, ConfigurationTarget.USER);

		// Sun vs Moon SVG rendering
		const sunSvg = createAexusThemeToggleIconSvg(true);
		const moonSvg = createAexusThemeToggleIconSvg(false);
		assert.strictEqual(sunSvg.querySelectorAll('circle').length, 1);
		assert.strictEqual(sunSvg.querySelectorAll('line').length, 8);
		assert.strictEqual(moonSvg.querySelectorAll('path').length, 1);
	});
});
