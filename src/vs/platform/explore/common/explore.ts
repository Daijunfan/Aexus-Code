/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const EXPLORE_CHANNEL_NAME = 'aexusExplore';
export const EXPLORE_STORAGE = 'aexus-explore';

export interface IExploreViewSync {
	readonly theme: 'light' | 'dark';
	readonly visible: boolean;
	readonly zoomFactor: number;
	readonly secretary?: 'open' | 'toggle';
}

export interface IExploreMainService {
	getURL(): Promise<string>;
	syncExploreView(browserViewId: string, state: IExploreViewSync): Promise<void>;
}
