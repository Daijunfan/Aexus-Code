/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../../base/common/event.js';

export const EXPLORE_CHANNEL_NAME = 'aexusExplore';

export interface IExploreStatus {
	readonly state: 'stopped' | 'connecting' | 'ready' | 'reconnecting' | 'error';
	readonly url?: string;
	readonly localPort?: number;
	readonly remoteHost?: string;
	readonly remotePort?: number;
	readonly error?: string;
	readonly attempt?: number;
}

export interface IExploreViewSync {
	readonly theme: 'light' | 'dark';
	readonly visible: boolean;
	readonly zoomFactor: number;
}

export interface IExploreMainService {
	readonly onDidChangeStatus: Event<IExploreStatus>;
	ensureStarted(): Promise<IExploreStatus>;
	reconnect(): Promise<IExploreStatus>;
	authenticateExploreView(browserViewId: string): Promise<IExploreStatus>;
	syncExploreView(browserViewId: string, state: IExploreViewSync): Promise<void>;
	shutdown(): Promise<void>;
}
