/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const IWorkViewService = createDecorator<IWorkViewService>('workViewService');
export const AexusWorkViewContext = new RawContextKey<boolean>('aexusWorkViewActive', false);
export type WorkspaceView = 'build' | 'work';

export const workViewGlobalCommands: ReadonlySet<string> = new Set([
	'workbench.action.showCommands', 'workbench.action.aexus.showPlugins', 'aexus.toggleColorTheme',
	'workbench.action.aexus.switchToBuild', 'workbench.action.aexus.switchToWork', 'workbench.action.aexus.toggleBuildWork',
	'workbench.action.zoomIn', 'workbench.action.zoomOut', 'workbench.action.zoomReset',
	'workbench.action.toggleFullScreen', 'workbench.action.quit', 'workbench.action.closeWindow',
]);

export interface IWorkViewService {
	readonly _serviceBrand: undefined;
	readonly activeView: WorkspaceView;
	readonly onDidChangeView: Event<WorkspaceView>;
	setActiveView(view: WorkspaceView): void;
	restore(): void;
	getWorkBlockers(): Promise<readonly string[]>;
}
