/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import {
	IAdeAgent,
	IAdeEditorService,
	IAdeProjectOpenOptions,
	IAdeProjectsService,
	parseAdeProjectEditorUri
} from '../common/ade.js';
import { AdeCloudHostsEditorInput, AdeCloudHostsEditorPane } from './adeCloudHostsEditorPane.js';
import { AdeEngineeringEditorInput } from './aetherEngineeringInput.js';
import { IAetherWorkbench } from './aetherWorkbench.js';

export function extractProjectPageIdFromEditor(editor: EditorInput | undefined): string | undefined {
	return editor && !editor.isDisposed() ? parseAdeProjectEditorUri(editor.resource) : undefined;
}

export class AdeEditorService implements IAdeEditorService {
	declare readonly _serviceBrand: undefined;
	constructor(
		@IEditorService private readonly editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAdeProjectsService private readonly projects: IAdeProjectsService,
		@IInstantiationService private readonly instantiate: IInstantiationService
	) {}
	get activeEditor() {
		return this.editors.activeEditor;
	}
	getActiveProjectPageId() {
		return extractProjectPageIdFromEditor(this.activeEditor);
	}
	getActiveFolderUri() {
		const id = this.getActiveProjectPageId();
		return id ? this.projects.getFolderForProjectPage(id)?.uri : this.projects.selectedProject?.uri;
	}
	isSessionActive(resource: URI) {
		const editor = this.activeEditor;
		return (
			(editor instanceof ChatEditorInput ? editor.sessionResource : editor?.resource)?.toString() === resource.toString()
		);
	}
	async openProjectPage(projectId: string, options?: IAdeProjectOpenOptions) {
		this.projects.selectProjectPage(projectId);
		const existing =
			!options?.side &&
			this.groups.groups.find((group) => group.editors.some((e) => extractProjectPageIdFromEditor(e) === projectId));
		const input = (existing && existing.editors.find(e => extractProjectPageIdFromEditor(e) === projectId)) ||
			this.instantiate.createInstance(AdeEngineeringEditorInput, projectId);
		await this.editors.openEditor(input, { pinned: true }, existing ? existing.id : options?.side ? SIDE_GROUP : undefined);
	}
	async closeProjectPageEditors(projectId: string) {
		await Promise.all(
			this.groups.groups.map((group) =>
				group.closeEditors(group.editors.filter((e) => extractProjectPageIdFromEditor(e) === projectId))
			)
		);
	}
	async openAgent(unitId: string, options?: { readonly projectId?: string; readonly side?: boolean }) {
		const pid = options?.projectId ?? this.projects.selectedProjectPageId;
		if (!pid) {
			throw new Error('Please select an Aether Engineering project.');
		}
		const service = this.instantiate.invokeFunction((accessor) => accessor.get(IAetherWorkbench));
		await service.openUnit(pid, unitId);
	}
	async closeAgents(agents: readonly IAdeAgent[]) {
		const resources = new Set(agents.map((a) => a.session.resource.toString()));
		await Promise.all(
			this.groups.groups.map((group) =>
				group.closeEditors(
					group.editors.filter(
						(e) => e instanceof ChatEditorInput && !!e.sessionResource && resources.has(e.sessionResource.toString())
					)
				)
			)
		);
	}
	async openCloudHosts(alias?: string, options?: { readonly side?: boolean }) {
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
		await this.editors.openEditor(
			{ resource, options: { pinned: true, ...options } },
			this.getActiveProjectPageId() ? SIDE_GROUP : undefined
		);
	}
	async openDiff(original: URI, modified: URI, label?: string, project?: URI, options?: IEditorOptions) {
		if (project) {
			this.projects.selectProject(project);
		}
		await this.editors.openEditor(
			{ original: { resource: original }, modified: { resource: modified }, label, options: { pinned: true, ...options } },
			this.getActiveProjectPageId() ? SIDE_GROUP : undefined
		);
	}
}
