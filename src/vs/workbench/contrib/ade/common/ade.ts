/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { URI } from '../../../../base/common/uri.js';
import { ADE_REGISTERED_ENGINES } from '../../../../platform/ade/common/adeModels.js';
import { RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { WorkbenchModeViewContainers } from '../../../services/workbenchMode/common/workbenchMode.js';

export function formatLevelLabel(level: number): string { return `L${Math.max(1, Math.floor(level))}`; }
export interface IAdeWorkspaceFolder {
	readonly folder_id: string;
	readonly folder_uri: string;
	readonly display_name: string;
	readonly host: string;
	readonly sort_order: number;
	readonly collapsed: boolean;
	readonly created_at: number;
	readonly updated_at: number;
}

export const ADE_PROJECTS_VIEW_ID = 'workbench.ade.projects';
export const ADE_INSPECTOR_CONTAINER_ID = WorkbenchModeViewContainers.adeInspector;
export const ADE_ACTIVE_SESSIONS_VIEW_ID = 'workbench.ade.activeSessions';
export const ADE_SESSION_SCHEME = 'aexus-agent';
export const ADE_CLOUD_HOSTS_SCHEME = 'aexus-cloud-hosts';

export const ADE_ADD_PROJECT_FOLDER_COMMAND_ID = 'workbench.action.ade.addProjectFolder';
export const ADE_REMOVE_PROJECT_COMMAND_ID = 'workbench.action.ade.removeProjectFolder';
export const ADE_DELETE_PROJECT_COMMAND_ID = 'workbench.action.ade.deleteProjectFolder';
export const ADE_RENAME_PROJECT_COMMAND_ID = 'workbench.action.ade.renameProjectFolder';
export const ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID = 'workbench.action.aexusCloudHosts.manage';
export const ADE_ADD_CLOUD_PROJECT_COMMAND_ID = 'workbench.action.aexusCloudHosts.addProject';
export const ADE_IMPORT_VSCODE_CLOUD_HOSTS_COMMAND_ID = 'workbench.action.aexusCloudHosts.importFromVSCode';

export function isStandaloneAgentSessionResource(resource: URI): boolean {
	return resource.scheme.startsWith('aexus-')
		&& (ADE_REGISTERED_ENGINES as readonly string[]).includes(resource.scheme.slice('aexus-'.length));
}

export function normalizeAdeShortEngineId(raw: string): string {
	const low = raw.trim().toLowerCase();
	if (low === 'claude-code' || low === 'aexus-claude') {
		return 'claude';
	}
	if (low === 'agy' || low === 'aexus-antigravity') {
		return 'antigravity';
	}
	if (low === 'deepseek' || low === 'aexus-dsh') {
		return 'dsh';
	}
	if (low.startsWith('aexus-')) {
		return low.slice('aexus-'.length);
	}
	return low;
}

/**
 * Deterministic session resource URI per employee (`aexus-<engine>:/ade-${projectId}-${agentId}`, `plan.md` §7.3).
 */
export function buildAdeEmployeeSessionUri(engine: string, projectId: string, agentId: string): URI {
	const shortEng = normalizeAdeShortEngineId(engine);
	return URI.from({
		scheme: `aexus-${shortEng}`,
		path: `/ade-${projectId}-${agentId}`,
	});
}

export function parseAdeEmployeeSessionUri(uri: URI | undefined): {
	readonly engine: string;
	readonly projectId: string;
	readonly agentId: string;
} | undefined {
	if (!uri || !uri.scheme.startsWith('aexus-')) {
		return undefined;
	}
	const engine = uri.scheme.slice('aexus-'.length);
	const rawPath = uri.path.replace(/^\/+/, '');
	if (!rawPath.startsWith('ade-')) {
		return undefined;
	}
	const rest = rawPath.slice('ade-'.length);
	if (!rest || rest.includes('/')) {
		return undefined;
	}
	const legacySepIdx = rest.indexOf('::');
	if (legacySepIdx > 0 && legacySepIdx + 2 < rest.length) {
		const projectId = rest.slice(0, legacySepIdx);
		const agentId = rest.slice(legacySepIdx + 2);
		return projectId && agentId ? { engine, projectId, agentId } : undefined;
	}
	const doubleDashIdx = rest.indexOf('--');
	if (doubleDashIdx > 0 && doubleDashIdx + 2 < rest.length) {
		const projectId = rest.slice(0, doubleDashIdx);
		const agentId = rest.slice(doubleDashIdx + 2);
		if (projectId && agentId && !projectId.endsWith('-') && !agentId.startsWith('-')) {
			return { engine, projectId, agentId };
		}
	}
	// projectId starts with proj_... and agentId starts with agent_... (or custom IDs without slash)
	const agentIdx = rest.lastIndexOf('-agent_');
	if (agentIdx > 0 && agentIdx < rest.length - 1) {
		return {
			engine,
			projectId: rest.slice(0, agentIdx),
			agentId: rest.slice(agentIdx + 1),
		};
	}
	const projPrefixMatch = /^(proj_[A-Za-z0-9_]+)-(.+)$/.exec(rest);
	if (projPrefixMatch && projPrefixMatch[1] && projPrefixMatch[2]) {
		return {
			engine,
			projectId: projPrefixMatch[1],
			agentId: projPrefixMatch[2],
		};
	}
	const sep = rest.indexOf('-');
	if (sep <= 0 || sep >= rest.length - 1) {
		return undefined;
	}
	return {
		engine,
		projectId: rest.slice(0, sep),
		agentId: rest.slice(sep + 1),
	};
}

/**
 * Workspace Folder item in ADE mode (supports both local `file://` and remote `aexus-ssh://` folders).
 */
export interface IAdeProject {
	readonly uri: URI;
	readonly name: string;
	readonly folderId?: string;
	readonly host?: string;
	readonly collapsed?: boolean;
}

export interface IAdeSession {
	readonly engineId: string;
	readonly resource: URI;
}

export const AdeProjectFocusedContext = new RawContextKey<boolean>('aexusAdeProjectFocused', false);
export const IAdeProjectsService = createDecorator<IAdeProjectsService>('adeProjectsService');

export type AdeProjectsChangeKind = 'order' | 'selection' | 'workspace';

export interface IAdeProjectsService {
	readonly _serviceBrand: undefined;

	readonly folders: readonly IAdeWorkspaceFolder[];
	/** Workspace folders registered in ADE mode (compatible with terminal & workbenchMode consumers). */
	readonly projects: readonly IAdeProject[];

	readonly selectedProject: IAdeProject | undefined;
	readonly focusedProject?: IAdeProject;
	focusProject?(uri?: URI): void;
	readonly onDidChange: Event<AdeProjectsChangeKind | void>;

	getProjectName(projectUri: URI): string;

	registerProject(uri: URI, name?: string): IAdeProject;
	registerWorkspaceFolderAsync?(uri: URI, name?: string): Promise<IAdeProject>;
	migrateCloudHostAlias?(oldAlias: string, newAlias: string): Promise<number> | number;
	unregisterProject(uri: URI): void;
	removeProject(uri: URI): void;
	removeWorkspaceFolderAsync?(uri: URI): Promise<void>;
	moveProjectFolder(sourceUri: URI, targetUri: URI | undefined, after: boolean): void;
	syncProjectOrder?(orderedUris: readonly URI[]): void;
	setFolderCollapsed?(folderUri: URI, collapsed: boolean): Promise<void>;
	runWithSuppressedWorkspaceSync?<T>(fn: () => Promise<T>): Promise<T>;
	ensureCatalogPersisted?(): void;

	selectProject(resource: URI): void;
}

export const IAdeEditorService = createDecorator<IAdeEditorService>('adeEditorService');

export interface IAdeEditorService {
	readonly _serviceBrand: undefined;
	readonly activeEditor: EditorInput | undefined;
	getActiveFolderUri(): URI | undefined;
	openCloudHosts?(hostIdOrAlias?: string, options?: { readonly side?: boolean }): Promise<void>;
	openFile(resource: URI, projectUriOrAgentId?: URI | string, options?: IEditorOptions): Promise<void>;
	openDiff(original: URI, modified: URI, label?: string, projectUri?: URI, options?: IEditorOptions): Promise<void>;
}
