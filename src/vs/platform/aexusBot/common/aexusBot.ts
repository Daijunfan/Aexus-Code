/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../../base/common/event.js';

export const AEXUS_BOT_CHANNEL_NAME = 'aexusBot';

export interface IAexusBotStatus {
	readonly state: 'stopped' | 'starting' | 'ready' | 'lock-conflict' | 'error';
	readonly url?: string;
	readonly port?: number;
	readonly error?: string;
}

export interface IAexusBotWorkViewSync {
	readonly theme: 'light' | 'dark';
	readonly visible: boolean;
	readonly zoomFactor: number;
}

export interface IAexusBotDownloadEvent {
	readonly filename: string;
	readonly state: 'completed' | 'failed';
	readonly path?: string;
}

export interface IAexusBotMainService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeStatus: Event<IAexusBotStatus>;
	readonly onDidDownload: Event<IAexusBotDownloadEvent>;
	readonly onDidRequestTheme: Event<'light' | 'dark'>;
	ensureStarted(): Promise<IAexusBotStatus>;
	restart(): Promise<IAexusBotStatus>;
	authenticateWorkView(browserViewId: string): Promise<IAexusBotStatus>;
	syncWorkView(browserViewId: string, state: IAexusBotWorkViewSync): Promise<void>;
	hibernateIfIdle(): Promise<boolean>;
	shutdown(): Promise<void>;
}
