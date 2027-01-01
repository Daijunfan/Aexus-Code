/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { ContextKeyExpr, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const IWorkViewService = createDecorator<IWorkViewService>('workViewService');
export const AexusWorkViewContext = new RawContextKey<boolean>('aexusWorkViewActive', false);
export const AexusExploreViewContext = new RawContextKey<boolean>('aexusExploreViewActive', false);
export const AexusEmbeddedViewContext = ContextKeyExpr.or(AexusWorkViewContext, AexusExploreViewContext)!;
export const AexusBuildViewContext = ContextKeyExpr.and(AexusWorkViewContext.negate(), AexusExploreViewContext.negate())!;
export type WorkspaceView = 'build' | 'work' | 'explore';

export const workViewGlobalCommands: ReadonlySet<string> = new Set([
	'workbench.action.showCommands', 'aexus.toggleColorTheme',
	'workbench.action.aexus.switchToBuild', 'workbench.action.aexus.switchToWork', 'workbench.action.aexus.switchToExplore',
	'workbench.action.aexus.toggleBuildWork', 'workbench.action.aexus.toggleExplore',
	'workbench.action.ade.toggleSecretary', 'workbench.action.ade.openSecretary',
	'workbench.action.zoomIn', 'workbench.action.zoomOut', 'workbench.action.zoomReset',
	'workbench.action.toggleFullScreen', 'workbench.action.quit', 'workbench.action.closeWindow',
]);

export interface IWorkViewService {
	readonly _serviceBrand: undefined;
	readonly activeView: WorkspaceView;
	readonly onDidChangeView: Event<WorkspaceView>;
	setActiveView(view: WorkspaceView): void;
	handleEmbeddedSecretary(action: 'open' | 'toggle'): boolean;
	restore(): void;
}
