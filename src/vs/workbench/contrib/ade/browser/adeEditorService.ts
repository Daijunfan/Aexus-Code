/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { dirname } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { ILifecycleService, LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { IWorkbenchModeService } from '../../../services/workbenchMode/common/workbenchMode.js';
import { AexusWorkViewContext } from '../../../services/workView/common/workView.js';
import {
	IAdeEditorService,
	IAdeProjectsService,
} from '../common/ade.js';
import { AdeCloudHostsEditorInput, AdeCloudHostsEditorPane } from './adeCloudHostsEditorPane.js';
import { asAdeProjectsSelectionRouting } from './adeProjectsService.js';

export class AdeEditorService extends Disposable implements IAdeEditorService {
	declare readonly _serviceBrand: undefined;
	private isSelectingFromEditor = false;
	constructor(
		@IEditorService private readonly editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAdeProjectsService private readonly projects: IAdeProjectsService,
		@IInstantiationService private readonly instantiate: IInstantiationService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IUriIdentityService private readonly uriIdentity: IUriIdentityService,
		@ILifecycleService private readonly lifecycle: ILifecycleService,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@IContextKeyService private readonly contextKeys: IContextKeyService,
		@ICommandService private readonly commands: ICommandService,
	) {
		super();
		this._register(this.editors.onDidActiveEditorChange(() => this.handleActiveEditorChanged()));
	}
	get activeEditor() {
		return this.editors.activeEditor;
	}
	private resolveOwningWorkspaceFolderUri(fileResource: URI): URI {
		const candidates = this.projects.projects.filter((p) => this.uriIdentity.extUri.isEqualOrParent(fileResource, p.uri));
		candidates.sort((a, b) => b.uri.path.length - a.uri.path.length);
		return candidates[0]?.uri ?? dirname(fileResource);
	}
	private handleActiveEditorChanged(): void {
		const active = this.activeEditor;
		if (!active || this.lifecycle.phase < LifecyclePhase.Restored || this.modes.mode !== 'ade' || this.isSelectingFromEditor) {
			return;
		}
		const routing = asAdeProjectsSelectionRouting(this.projects);
		this.isSelectingFromEditor = true;
		try {
			if (active instanceof AdeCloudHostsEditorInput) {
				const activePane = this.editors.activeEditorPane;
				const selectedHostUri = activePane instanceof AdeCloudHostsEditorPane
					? activePane.getSelectedCloudHostUri()
					: routing?.selectedCloudHostUri;
				routing?.setSelectionSource(selectedHostUri ? 'cloudHost' : 'editor', selectedHostUri);
				return;
			}
			if (active.resource && (active.resource.scheme === Schemas.file || active.resource.scheme === AEXUS_SSH_SCHEME)) {
				routing?.setSelectionSource('editor');
			}
		} finally {
			this.isSelectingFromEditor = false;
		}
	}
	getActiveFolderUri() {
		const routing = asAdeProjectsSelectionRouting(this.projects);
		if (routing?.lastSelectionSource === 'sidebar') {
			if (this.projects.selectedProject) {
				return this.projects.selectedProject.uri;
			}
		}

		const active = this.activeEditor;
		const activePane = this.editors.activeEditorPane;
		if (activePane instanceof AdeCloudHostsEditorPane) {
			const paneHostUri = activePane.getSelectedCloudHostUri();
			if (paneHostUri) {
				return paneHostUri;
			}
		}
		if (active instanceof AdeCloudHostsEditorInput && routing?.selectedCloudHostUri) {
			return routing.selectedCloudHostUri;
		}

		if (active?.resource && (active.resource.scheme === Schemas.file || active.resource.scheme === AEXUS_SSH_SCHEME)) {
			return this.resolveOwningWorkspaceFolderUri(active.resource);
		}

		return this.projects.selectedProject?.uri;
	}
	async openCloudHosts(alias?: string, options?: { readonly side?: boolean }) {
		if (AexusWorkViewContext.getValue(this.contextKeys)) {
			await this.commands.executeCommand('workbench.action.aexus.switchToBuild');
		}

		AdeCloudHostsEditorPane.makeRoom(this.layout);

		for (const group of this.groups.groups) {
			const input = group.editors.find((e) => e instanceof AdeCloudHostsEditorInput);
			if (input instanceof AdeCloudHostsEditorInput) {
				input.setFocusHostTarget(alias);
				const pane = await this.editors.openEditor(input, { pinned: true }, group.id);
				if (pane instanceof AdeCloudHostsEditorPane) {
					await pane.focusHost(alias);
				}
				return;
			}
		}
		await this.editors.openEditor(
			this.instantiate.createInstance(AdeCloudHostsEditorInput, alias),
			{ pinned: true },
			options?.side ? SIDE_GROUP : undefined
		);
	}
	async openFile(resource: URI, project?: URI | string, options?: IEditorOptions) {
		if (URI.isUri(project)) {
			this.projects.selectProject(project);
		}
		asAdeProjectsSelectionRouting(this.projects)?.setSelectionSource('editor');
		await this.editors.openEditor(
			{ resource, options: { pinned: true, ...options } },
		);
	}
	async openDiff(original: URI, modified: URI, label?: string, project?: URI, options?: IEditorOptions) {
		if (project) {
			this.projects.selectProject(project);
		}
		asAdeProjectsSelectionRouting(this.projects)?.setSelectionSource('editor');
		await this.editors.openEditor(
			{ original: { resource: original }, modified: { resource: modified }, label, options: { pinned: true, ...options } },
		);
	}
}
