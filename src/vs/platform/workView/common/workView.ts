/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../../base/common/event.js';

export const WORK_VIEW_CHANNEL_NAME = 'aexusWork';

export interface IWorkViewSync {
	readonly theme: 'light' | 'dark';
	readonly visible: boolean;
	readonly zoomFactor: number;
}

export interface IWorkDownloadEvent {
	readonly filename: string;
	readonly state: 'completed' | 'failed';
	readonly path?: string;
}

export interface IWorkMainService {
	readonly onDidDownload: Event<IWorkDownloadEvent>;
	readonly onDidRequestTheme: Event<'light' | 'dark'>;
	getWorkURL(): Promise<string>;
	attachWorkView(browserViewId: string): Promise<string>;
	syncWorkView(browserViewId: string, state: IWorkViewSync): Promise<void>;
}
