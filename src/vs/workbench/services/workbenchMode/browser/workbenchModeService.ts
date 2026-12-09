/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IContextKey, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { AdeEditorPartContext, IWorkbenchModeService, WorkbenchMode, WorkbenchModeContext } from '../common/workbenchMode.js';

export class WorkbenchModeService extends Disposable implements IWorkbenchModeService {
	declare readonly _serviceBrand: undefined;
	private readonly context: IContextKey<WorkbenchMode>;
	private readonly adeEditorPartContext: IContextKey<boolean>;
	private readonly changeEmitter = this._register(new Emitter<WorkbenchMode>());
	readonly onDidChangeMode = this.changeEmitter.event;
	private currentMode: WorkbenchMode;
	private pendingTransition: Promise<void> = Promise.resolve();
	private firingModeChange = false;

	constructor(
		@IStorageService private readonly storageService: IStorageService,
		@IContextKeyService contextKeyService: IContextKeyService,
	) {
		super();
		this.currentMode = storageService.get('aexus.workbench.mode', StorageScope.WORKSPACE) === 'ade' ? 'ade' : 'ide';
		this.context = WorkbenchModeContext.bindTo(contextKeyService);
		this.context.set(this.currentMode);
		this.adeEditorPartContext = AdeEditorPartContext.bindTo(contextKeyService);
		this.adeEditorPartContext.set(this.currentMode === 'ade');
	}

	get mode(): WorkbenchMode { return this.currentMode; }

	setMode(mode: WorkbenchMode): void {
		if (mode === this.currentMode) {
			return;
		}
		this.currentMode = mode;
		this.context.set(mode);
		this.adeEditorPartContext.set(mode === 'ade');
		this.storageService.store('aexus.workbench.mode', mode, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.firingModeChange = true;
		try {
			this.changeEmitter.fire(mode);
		} finally {
			this.firingModeChange = false;
		}
	}

	registerTransitionBarrier(promise: Promise<void>): void {
		const prev = this.pendingTransition;
		this.pendingTransition = Promise.all([prev, promise.catch(() => undefined)]).then(() => undefined);
	}

	async whenModeTransitionIdle(): Promise<void> {
		if (this.firingModeChange) {
			// Yield one microtask so all synchronous `onDidChangeMode` listeners register their transition barriers first
			await Promise.resolve();
		}
		let observed = this.pendingTransition;
		while (true) {
			await observed;
			if (this.pendingTransition === observed) {
				break;
			}
			observed = this.pendingTransition;
		}
	}
}

registerSingleton(IWorkbenchModeService, WorkbenchModeService, InstantiationType.Delayed);
