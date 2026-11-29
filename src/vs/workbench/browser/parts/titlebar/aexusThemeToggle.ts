/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ColorScheme, isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';

export const AEXUS_TOGGLE_COLOR_THEME_COMMAND_ID = 'aexus.toggleColorTheme';
export const AEXUS_DEFAULT_DARK_THEME = 'Default Dark Modern';
export const AEXUS_DEFAULT_LIGHT_THEME = 'Default Light Modern';
export const AEXUS_LAST_DARK_THEME_STORAGE_KEY = 'aexus.themeToggle.lastDarkTheme';
export const AEXUS_LAST_LIGHT_THEME_STORAGE_KEY = 'aexus.themeToggle.lastLightTheme';

export interface IAexusThemeToggleMemory {
	lastDarkTheme?: string;
	lastLightTheme?: string;
}

export interface IAexusThemeToggleDecision {
	readonly nextTheme: string;
	readonly targetKind: 'light' | 'dark';
}

const fallbackThemeMemory: IAexusThemeToggleMemory = {};

function readRememberedTheme(
	key: string,
	fallbackDefault: string,
	storageService?: IStorageService,
	memory?: IAexusThemeToggleMemory,
): string {
	const fromStorage = storageService?.get(key, StorageScope.PROFILE)?.trim();
	if (fromStorage) {
		return fromStorage;
	}
	const fromMemory = key === AEXUS_LAST_DARK_THEME_STORAGE_KEY
		? memory?.lastDarkTheme?.trim()
		: memory?.lastLightTheme?.trim();
	return fromMemory || fallbackDefault;
}

function writeRememberedTheme(
	key: string,
	themeName: string | undefined,
	storageService?: IStorageService,
	memory?: IAexusThemeToggleMemory,
): void {
	const trimmed = themeName?.trim();
	if (!trimmed) {
		return;
	}
	if (memory) {
		if (key === AEXUS_LAST_DARK_THEME_STORAGE_KEY) {
			memory.lastDarkTheme = trimmed;
		} else {
			memory.lastLightTheme = trimmed;
		}
	}
	storageService?.store(key, trimmed, StorageScope.PROFILE, StorageTarget.USER);
}

/**
 * Computes the next Light <-> Dark color theme while remembering the last-used
 * dark and light themes in `IStorageService` (with an in-memory fallback).
 */
export function computeNextAexusColorTheme(
	currentThemeScheme: ColorScheme,
	currentConfiguredTheme: string | undefined,
	storageService?: IStorageService,
	memory: IAexusThemeToggleMemory = fallbackThemeMemory,
): IAexusThemeToggleDecision {
	if (isDark(currentThemeScheme)) {
		writeRememberedTheme(AEXUS_LAST_DARK_THEME_STORAGE_KEY, currentConfiguredTheme, storageService, memory);
		const nextTheme = readRememberedTheme(
			AEXUS_LAST_LIGHT_THEME_STORAGE_KEY,
			AEXUS_DEFAULT_LIGHT_THEME,
			storageService,
			memory,
		);
		return { nextTheme, targetKind: 'light' };
	}

	writeRememberedTheme(AEXUS_LAST_LIGHT_THEME_STORAGE_KEY, currentConfiguredTheme, storageService, memory);
	const nextTheme = readRememberedTheme(
		AEXUS_LAST_DARK_THEME_STORAGE_KEY,
		AEXUS_DEFAULT_DARK_THEME,
		storageService,
		memory,
	);
	return { nextTheme, targetKind: 'dark' };
}

/**
 * Executes a 1-click Light <-> Dark theme toggle and persists `workbench.colorTheme`
 * to user configuration.
 */
export async function toggleAexusColorTheme(
	themeService: Pick<IThemeService, 'getColorTheme'>,
	configurationService: Pick<IConfigurationService, 'getValue' | 'updateValue'>,
	storageService?: IStorageService,
	memory: IAexusThemeToggleMemory = fallbackThemeMemory,
): Promise<IAexusThemeToggleDecision> {
	const activeTheme = themeService.getColorTheme();
	const currentConfiguredTheme = configurationService.getValue<string>('workbench.colorTheme');
	const decision = computeNextAexusColorTheme(
		activeTheme.type,
		currentConfiguredTheme,
		storageService,
		memory,
	);
	await configurationService.updateValue('workbench.colorTheme', decision.nextTheme, ConfigurationTarget.USER);
	return decision;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Creates a crisp 14x14 Sun (for dark mode -> switch to light) or Moon (for light mode -> switch to dark) SVG icon.
 */
export function createAexusThemeToggleIconSvg(currentlyDark: boolean): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', '0 0 16 16');
	svg.setAttribute('width', '14');
	svg.setAttribute('height', '14');
	svg.setAttribute('fill', 'none');
	svg.setAttribute('stroke', 'currentColor');
	svg.setAttribute('stroke-width', '1.45');
	svg.setAttribute('stroke-linecap', 'round');
	svg.setAttribute('stroke-linejoin', 'round');
	svg.setAttribute('aria-hidden', 'true');

	if (currentlyDark) {
		// Sun icon (click to switch to Light Theme)
		const circle = document.createElementNS(SVG_NS, 'circle');
		circle.setAttribute('cx', '8');
		circle.setAttribute('cy', '8');
		circle.setAttribute('r', '3.1');
		svg.appendChild(circle);

		const rays = [
			['8', '1.6', '8', '3.1'],
			['8', '12.9', '8', '14.4'],
			['1.6', '8', '3.1', '8'],
			['12.9', '8', '14.4', '8'],
			['3.47', '3.47', '4.53', '4.53'],
			['11.47', '11.47', '12.53', '12.53'],
			['12.53', '3.47', '11.47', '4.53'],
			['4.53', '11.47', '3.47', '12.53'],
		] as const;
		for (const [x1, y1, x2, y2] of rays) {
			const line = document.createElementNS(SVG_NS, 'line');
			line.setAttribute('x1', x1);
			line.setAttribute('y1', y1);
			line.setAttribute('x2', x2);
			line.setAttribute('y2', y2);
			svg.appendChild(line);
		}
	} else {
		// Crescent Moon icon (click to switch to Dark Theme)
		const path = document.createElementNS(SVG_NS, 'path');
		path.setAttribute('d', 'M13.2 9.95A5.4 5.4 0 0 1 6.05 2.8a5.5 5.5 0 1 0 7.15 7.15Z');
		svg.appendChild(path);
	}

	return svg;
}
