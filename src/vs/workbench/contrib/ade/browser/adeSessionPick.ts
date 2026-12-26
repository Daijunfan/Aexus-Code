/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import type { IAdeEngine } from './adeSessionsService.js';

export function sessionPickTime(timestamp?: number): string | undefined {
	if (!timestamp) { return undefined; }
	const date = new Date(timestamp);
	return date.toLocaleString(undefined, date.toDateString() === new Date().toDateString()
		? { hour: '2-digit', minute: '2-digit', hour12: false }
		: { month: 'short', day: 'numeric' });
}

export function agentPickerIcon(icon: IAdeEngine['icon']) {
	if (!icon) { return {}; }
	const iconClasses = ['aexus-agent-choice'];
	return URI.isUri(icon)
		? { iconClasses, iconPath: { dark: icon, light: icon } }
		: { iconClasses, iconClass: ThemeIcon.asClassName(icon) };
}

export function agentEnginePick(engine: IAdeEngine) {
	return { label: engine.name, engine, ...agentPickerIcon(engine.icon) };
}

export function formatCompactRelativeTime(timestamp: number): string {
	if (!timestamp || !Number.isFinite(timestamp)) {
		return '';
	}
	const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
	if (diffSec < 60) {
		return localize('adeTimeNow', "now");
	}
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) {
		return `${diffMin}m`;
	}
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) {
		return `${diffHr}h`;
	}
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay < 7) {
		return `${diffDay}d`;
	}
	const diffWeek = Math.floor(diffDay / 7);
	if (diffDay < 365) {
		return `${diffWeek}w`;
	}
	return `${Math.floor(diffDay / 365)}y`;
}
