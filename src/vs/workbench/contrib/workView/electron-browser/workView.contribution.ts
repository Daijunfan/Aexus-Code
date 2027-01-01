/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { Emitter } from '../../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { WORK_VIEW_CHANNEL_NAME, IWorkMainService } from '../../../../platform/workView/common/workView.js';
import { IContextKey, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { EXPLORE_CHANNEL_NAME, IExploreMainService } from '../../../../platform/explore/common/explore.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { AexusEmbeddedViewContext, AexusExploreViewContext, AexusWorkViewContext, IWorkViewService, WorkspaceView } from '../../../services/workView/common/workView.js';
import { ExploreViewHost } from './exploreViewHost.js';
import { WorkViewHost } from './workViewHost.js';

const activeViewKey = 'aexus.workView.active';

export class WorkViewService extends Disposable implements IWorkViewService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<WorkspaceView>());
	readonly onDidChangeView = this.changed.event;
	private readonly workActive: IContextKey<boolean>;
	private readonly exploreActive: IContextKey<boolean>;
	private host?: WorkViewHost;
	private exploreHost?: ExploreViewHost;
	private view?: WorkspaceView;

	constructor(
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@IStorageService private readonly storage: IStorageService,
		@IContextKeyService private readonly contextKeys: IContextKeyService,
		@IMainProcessService private readonly mainProcessService: IMainProcessService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();
		this.workActive = AexusWorkViewContext.bindTo(contextKeys);
		this.exploreActive = AexusExploreViewContext.bindTo(contextKeys);
	}

	get activeView(): WorkspaceView { return this.view ?? 'build'; }

	handleEmbeddedSecretary(action: 'open' | 'toggle'): boolean {
		if (this.activeView === 'explore') {
			this.exploreHost?.requestSecretary(action);
			return true;
		}
		if (this.activeView === 'work') {
			this.host?.setSecretaryVisible(action === 'open' || !this.host.secretaryVisible);
			return true;
		}
		return false;
	}

	restore(): void {
		if (this.view) {
			return;
		}
		const saved = this.storage.get(activeViewKey, StorageScope.PROFILE);
		if (saved === 'work' || saved === 'explore') {
			this.setActiveView(saved);
		}
	}

	setActiveView(view: WorkspaceView): void {
		if (this.view === view) {
			return;
		}
		const previous = this.activeView;
		const work = view === 'work';
		const explore = view === 'explore';
		if (work && !this.host) {
			const website = ProxyChannel.toService<IWorkMainService>(this.mainProcessService.getChannel(WORK_VIEW_CHANNEL_NAME));
			// WorkViewHost normally focuses Build on every hide. Keep focus ownership here
			// so switching directly to Explore never activates the covered editor.
			const layout: IWorkbenchLayoutService = Object.create(this.layout, { focusPart: { value: () => { } } });
			const scoped = this._register(this.instantiation.createChild(new ServiceCollection([IWorkbenchLayoutService, layout])));
			this.host = this._register(scoped.createInstance(WorkViewHost, website));
		}
		if (explore && !this.exploreHost) {
			const exploreService = ProxyChannel.toService<IExploreMainService>(this.mainProcessService.getChannel(EXPLORE_CHANNEL_NAME));
			this.exploreHost = this._register(this.instantiation.createInstance(ExploreViewHost, exploreService));
		}
		this.view = view;
		this.contextKeys.bufferChangeEvents(() => {
			this.workActive.set(work);
			this.exploreActive.set(explore);
		});
		this.storage.store(activeViewKey, view, StorageScope.PROFILE, StorageTarget.USER);
		if (previous === 'work') {
			this.host?.setVisible(false);
		} else if (previous === 'explore') {
			this.exploreHost?.setVisible(false);
		}
		if (work) {
			this.host?.setVisible(true);
		} else if (explore) {
			this.exploreHost?.setVisible(true);
		} else if (previous !== 'build') {
			this.layout.focusPart(Parts.EDITOR_PART, mainWindow);
		}
		this.changed.fire(view);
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
	{ id: 'workbench.action.aexus.switchToBuild', title: localize2('switchToBuild', "Switch to Code"), view: 'build' },
	{ id: 'workbench.action.aexus.switchToWork', title: localize2('switchToWork', "Switch to Nexus"), view: 'work' },
	{ id: 'workbench.action.aexus.switchToExplore', title: localize2('switchToExplore', "Switch to Insight"), view: 'explore' },
	{ id: 'workbench.action.aexus.toggleExplore', title: localize2('toggleExplore', "Toggle Insight"), view: undefined },
	{ id: 'workbench.action.aexus.toggleBuildWork', title: localize2('toggleBuildWork', "Toggle Code / Nexus"), view: undefined },
] as const) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: action.id, title: action.title, f1: true,
				menu: action.view ? { id: MenuId.MenubarViewMenu, group: '1_workspace', when: AexusEmbeddedViewContext } : undefined,
				keybinding: action.id !== 'workbench.action.aexus.toggleBuildWork' ? undefined : {
					weight: KeybindingWeight.WorkbenchContrib,
					primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyW,
					mac: { primary: KeyMod.WinCtrl | KeyMod.CtrlCmd | KeyCode.KeyW },
				},
			});
		}
		run(accessor: ServicesAccessor): void {
			const service = accessor.get(IWorkViewService);
			const target = action.id === 'workbench.action.aexus.toggleExplore' ? 'explore' : 'work';
			service.setActiveView(action.view ?? (service.activeView === target ? 'build' : target));
		}
	});
}
