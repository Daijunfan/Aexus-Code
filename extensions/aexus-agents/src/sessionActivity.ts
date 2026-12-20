/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { NativeSession } from './runtime';

export interface SessionProgress {
	steps?: { title: string; status: 'done' | 'in_progress' | 'pending' }[];
	focus?: string;
	goal?: string;
	startedAt?: number;
}

export interface LiveSession extends NativeSession {
	progress?: SessionProgress;
	engine: string;
	activity: 'running' | 'waiting';
	model?: string;
	agentName?: string;
	taskId?: string;
	parentEngine?: string;
	nativePending?: boolean;
	/** Confirmed automatic wake, in Unix milliseconds. */
	wakeAt?: number;
}

export const STALE_MS = 15 * 60_000;

// A quiet open turn expires at the same stale-record bound as its index.
export function openTurnActivity(progressAt: number): 'running' | 'waiting' {
	return progressAt > 0 && Date.now() - progressAt < STALE_MS ? 'running' : 'waiting';
}
