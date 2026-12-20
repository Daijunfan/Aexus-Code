/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { AEXUS_BOT_CHANNEL_NAME, IAexusBotMainService } from '../../../../platform/aexusBot/common/aexusBot.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { AexusWorkViewContext, IWorkViewService, WorkspaceView } from '../../../services/workView/common/workView.js';
import { WorkViewHost } from './workViewHost.js';

const activeViewKey = 'aexus.workView.active';

export class WorkViewService extends Disposable implements IWorkViewService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<WorkspaceView>());
	readonly onDidChangeView = this.changed.event;
	private readonly workActive = AexusWorkViewContext.bindTo(this.contextKeys);
	private readonly bot = ProxyChannel.toService<IAexusBotMainService>(this.mainProcessService.getChannel(AEXUS_BOT_CHANNEL_NAME));
	private host?: WorkViewHost;
	private view?: WorkspaceView;

	constructor(
		@IStorageService private readonly storage: IStorageService,
		@IContextKeyService private readonly contextKeys: IContextKeyService,
		@IMainProcessService private readonly mainProcessService: IMainProcessService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();
	}

	get activeView(): WorkspaceView { return this.view ?? 'build'; }

	restore(): void {
		if (!this.view && this.storage.get(activeViewKey, StorageScope.PROFILE) === 'work') {
			this.setActiveView('work');
		}
	}

	setActiveView(view: WorkspaceView): void {
		if (this.view === view) {
			return;
		}
		const work = view === 'work';
		if (work && !this.host) {
			this.host = this._register(this.instantiation.createInstance(WorkViewHost, this.bot));
		}
		this.view = view;
		this.workActive.set(work);
		this.storage.store(activeViewKey, view, StorageScope.PROFILE, StorageTarget.USER);
		this.host?.setVisible(work);
		this.changed.fire(view);
	}

	getWorkBlockers(): Promise<readonly string[]> {
		return this.bot.getWorkBlockers(this.host?.browserViewId);
	}
}

registerSingleton(IWorkViewService, WorkViewService, InstantiationType.Delayed);

class WorkViewContribution implements IWorkbenchContribution {
	constructor(@IWorkViewService service: IWorkViewService) {
		service.restore();
	}
}

registerWorkbenchContribution2('workbench.contrib.aexus.workView', WorkViewContribution, WorkbenchPhase.AfterRestored);

for (const action of [
	{ id: 'workbench.action.aexus.switchToBuild', title: localize2('switchToBuild', "Switch to Build"), view: 'build' },
	{ id: 'workbench.action.aexus.switchToWork', title: localize2('switchToWork', "Switch to Work"), view: 'work' },
	{ id: 'workbench.action.aexus.toggleBuildWork', title: localize2('toggleBuildWork', "Toggle Build / Work"), view: undefined },
] as const) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: action.id, title: action.title, f1: true,
				keybinding: action.view ? undefined : {
					weight: KeybindingWeight.WorkbenchContrib,
					primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyW,
					mac: { primary: KeyMod.WinCtrl | KeyMod.CtrlCmd | KeyCode.KeyW },
				},
			});
		}
		run(accessor: ServicesAccessor): void {
			const service = accessor.get(IWorkViewService);
			service.setActiveView(action.view ?? (service.activeView === 'work' ? 'build' : 'work'));
		}
	});
}
