/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { Event } from '../../../../base/common/event.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { AdeEditorPartContext, IWorkbenchModeService, WorkbenchMode, WorkbenchModeContext } from '../common/workbenchMode.js';

// Compatibility for extensions that still query the former workbench modes.
export class WorkbenchModeService extends Disposable implements IWorkbenchModeService {
	declare readonly _serviceBrand: undefined;
	readonly mode = 'ide';
	readonly onDidChangeMode: Event<WorkbenchMode> = Event.None;

	constructor(@IStorageService storage: IStorageService, @IContextKeyService contextKeyService: IContextKeyService) {
		super();
		storage.remove('aexus.workbench.mode', StorageScope.WORKSPACE);
		WorkbenchModeContext.bindTo(contextKeyService).set('ide');
		AdeEditorPartContext.bindTo(contextKeyService).set(false);
	}

	setMode(_mode: WorkbenchMode): void { }
}

registerSingleton(IWorkbenchModeService, WorkbenchModeService, InstantiationType.Delayed);
