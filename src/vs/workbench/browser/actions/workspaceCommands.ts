/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize, localize2 } from '../../../nls.js';
import { hasWorkspaceFileExtension, isWorkspaceIdentifier, IWorkspaceContextService, WorkbenchState } from '../../../platform/workspace/common/workspace.js';
import { IWorkspaceEditingService } from '../../services/workspaces/common/workspaceEditing.js';
import { basename, dirname, joinPath } from '../../../base/common/resources.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { mnemonicButtonLabel } from '../../../base/common/labels.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { FileKind, IFileService } from '../../../platform/files/common/files.js';
import { ServiceIdentifier, ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../platform/label/common/label.js';
import { IQuickInputService, IPickOptions, IQuickPickItem } from '../../../platform/quickinput/common/quickInput.js';
import { getIconClasses } from '../../../editor/common/services/getIconClasses.js';
import { IModelService } from '../../../editor/common/services/model.js';
import { ILanguageService } from '../../../editor/common/languages/language.js';
import { IFileDialogService, IPickAndOpenOptions } from '../../../platform/dialogs/common/dialogs.js';
import { URI, UriComponents } from '../../../base/common/uri.js';
import { Schemas } from '../../../base/common/network.js';
import { IFileToOpen, IFolderToOpen, IOpenEmptyWindowOptions, IOpenWindowOptions, IWorkspaceToOpen } from '../../../platform/window/common/window.js';
import { IRecent, IWorkspacesService } from '../../../platform/workspaces/common/workspaces.js';
import { IPathService } from '../../services/path/common/pathService.js';
import { ILocalizedString } from '../../../platform/action/common/action.js';
import { distinct } from '../../../base/common/arrays.js';
import { isNative } from '../../../base/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkbenchEnvironmentService } from '../../services/environment/common/environmentService.js';
import { IHostService } from '../../services/host/browser/host.js';

export const ADD_ROOT_FOLDER_COMMAND_ID = 'addRootFolder';
export const ADD_ROOT_FOLDER_LABEL: ILocalizedString = localize2('addProjects', 'Add Projects...');

export const SET_ROOT_FOLDER_COMMAND_ID = 'setRootFolder';

export const PICK_WORKSPACE_FOLDER_COMMAND_ID = '_workbench.pickWorkspaceFolder';

export const ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY = 'aexus.primaryProjectsWorkspaceUri.v1';

export interface IResolveStableProjectsWorkspaceOptions {
	readonly workspaceId: string;
	readonly workbenchState: WorkbenchState;
	readonly environmentService: IWorkbenchEnvironmentService;
	readonly uriIdentityService: IUriIdentityService;
	readonly storageService?: IStorageService;
	readonly fileService?: IFileService;
	readonly hostService?: IHostService;
}

export interface IStableProjectsWorkspaceTarget {
	readonly workspaceUri: URI;
	readonly openExistingInWindow: boolean;
	readonly isPrimary: boolean;
}

function tryGetOptionalService<T>(accessor: ServicesAccessor, identifier: ServiceIdentifier<T>): T | undefined {
	try {
		return accessor.get(identifier);
	} catch {
		return undefined;
	}
}

export function isManagedProjectsWorkspaceUri(
	uri: URI | null | undefined,
	environmentService: IWorkbenchEnvironmentService | undefined,
	uriIdentityService: IUriIdentityService,
): boolean {
	if (!uri || !environmentService?.untitledWorkspacesHome) {
		return false;
	}
	const projectsRoot = joinPath(dirname(environmentService.untitledWorkspacesHome), 'Projects');
	return uriIdentityService.extUri.isEqualOrParent(uri, projectsRoot) && basename(uri) === 'projects.code-workspace';
}

export function rememberPrimaryProjectsWorkspaceIfManaged(
	workspaceConfig: URI | null | undefined,
	environmentService: IWorkbenchEnvironmentService | undefined,
	storageService: IStorageService | undefined,
	uriIdentityService: IUriIdentityService,
): void {
	if (!storageService || !workspaceConfig || !isManagedProjectsWorkspaceUri(workspaceConfig, environmentService, uriIdentityService)) {
		return;
	}
	const existing = storageService.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE)?.trim();
	if (!existing) {
		storageService.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, workspaceConfig.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
	}
}

export async function resolveStableProjectsWorkspaceTarget(
	options: IResolveStableProjectsWorkspaceOptions,
): Promise<IStableProjectsWorkspaceTarget> {
	const {
		workspaceId,
		workbenchState,
		environmentService,
		uriIdentityService,
		storageService,
		fileService,
		hostService,
	} = options;
	const projectsRoot = joinPath(dirname(environmentService.untitledWorkspacesHome), 'Projects');
	const defaultPrimaryUri = joinPath(projectsRoot, 'default', 'projects.code-workspace');
	const fallbackUri = joinPath(projectsRoot, workspaceId, 'projects.code-workspace');

	let primaryUri = defaultPrimaryUri;
	const storedRaw = storageService?.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE)?.trim();
	if (storedRaw) {
		try {
			const parsed = URI.parse(storedRaw);
			if (parsed.scheme && parsed.path) {
				primaryUri = parsed;
			}
		} catch {
			// Fall back to deterministic default workspace URI if stored value is malformed.
		}
	}

	if (hostService) {
		const windows = await hostService.getWindows({ includeAuxiliaryWindows: false }).catch(() => undefined);
		const alreadyOpenElsewhere = Boolean(windows?.some(win =>
			win.workspace
			&& isWorkspaceIdentifier(win.workspace)
			&& uriIdentityService.extUri.isEqual(win.workspace.configPath, primaryUri)
		));
		if (alreadyOpenElsewhere) {
			return {
				workspaceUri: fallbackUri,
				openExistingInWindow: false,
				isPrimary: false,
			};
		}
	}

	const existsOnDisk = workbenchState === WorkbenchState.EMPTY && fileService
		? await fileService.exists(primaryUri).catch(() => false)
		: false;

	return {
		workspaceUri: primaryUri,
		openExistingInWindow: existsOnDisk && Boolean(hostService),
		isPrimary: true,
	};
}

interface IRawWorkspaceFileFolder {
	path?: string;
	uri?: string;
	name?: string;
}

async function mergeFoldersIntoExistingWorkspaceFile(
	workspaceUri: URI,
	foldersToAdd: readonly { uri: URI; name?: string }[],
	fileService: IFileService,
	uriIdentityService: IUriIdentityService,
): Promise<boolean> {
	let parsed: { folders?: IRawWorkspaceFileFolder[]; [key: string]: unknown };
	try {
		const raw = (await fileService.readFile(workspaceUri)).value.toString();
		const candidate = JSON.parse(raw) as unknown;
		if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
			return false;
		}
		parsed = candidate as { folders?: IRawWorkspaceFileFolder[]; [key: string]: unknown };
		if (parsed.folders !== undefined && !Array.isArray(parsed.folders)) {
			return false;
		}
	} catch {
		return false;
	}

	const existingFolders: IRawWorkspaceFileFolder[] = Array.isArray(parsed.folders) ? [...parsed.folders] : [];
	const existingKeys = new Set<string>();
	const workspaceDir = dirname(workspaceUri);
	for (const entry of existingFolders) {
		if (typeof entry?.uri === 'string' && entry.uri) {
			try {
				existingKeys.add(uriIdentityService.extUri.getComparisonKey(URI.parse(entry.uri)));
			} catch { /* ignore malformed entry */ }
		} else if (typeof entry?.path === 'string' && entry.path) {
			const resolved = entry.path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(entry.path)
				? URI.file(entry.path)
				: joinPath(workspaceDir, entry.path);
			existingKeys.add(uriIdentityService.extUri.getComparisonKey(resolved));
		}
	}

	let changed = false;
	for (const folder of foldersToAdd) {
		const key = uriIdentityService.extUri.getComparisonKey(folder.uri);
		if (existingKeys.has(key)) {
			continue;
		}
		existingKeys.add(key);
		const rawEntry: IRawWorkspaceFileFolder = folder.uri.scheme === Schemas.file
			? { path: folder.uri.fsPath }
			: { uri: folder.uri.toString() };
		if (folder.name) {
			rawEntry.name = folder.name;
		}
		existingFolders.push(rawEntry);
		changed = true;
	}

	if (changed) {
		try {
			const nextPayload = JSON.stringify({ ...parsed, folders: existingFolders }, null, '\t') + '\n';
			await fileService.writeFile(workspaceUri, VSBuffer.fromString(nextPayload));
		} catch {
			return false;
		}
	}
	return true;
}

// Command registration

CommandsRegistry.registerCommand({
	id: 'workbench.action.files.openFileFolderInNewWindow',
	handler: (accessor: ServicesAccessor) => accessor.get(IFileDialogService).pickFileFolderAndOpen({ forceNewWindow: true })
});

CommandsRegistry.registerCommand({
	id: '_files.pickFolderAndOpen',
	handler: (accessor: ServicesAccessor, options: { forceNewWindow: boolean }) => accessor.get(IFileDialogService).pickFolderAndOpen(options)
});

CommandsRegistry.registerCommand({
	id: 'workbench.action.files.openFolderInNewWindow',
	handler: (accessor: ServicesAccessor) => accessor.get(IFileDialogService).pickFolderAndOpen({ forceNewWindow: true })
});

CommandsRegistry.registerCommand({
	id: 'workbench.action.files.openFileInNewWindow',
	handler: (accessor: ServicesAccessor) => accessor.get(IFileDialogService).pickFileAndOpen({ forceNewWindow: true })
});

CommandsRegistry.registerCommand({
	id: 'workbench.action.openWorkspaceInNewWindow',
	handler: (accessor: ServicesAccessor) => accessor.get(IFileDialogService).pickWorkspaceAndOpen({ forceNewWindow: true })
});

CommandsRegistry.registerCommand({
	id: ADD_ROOT_FOLDER_COMMAND_ID,
	handler: async (accessor, projectFolders?: URI[]) => {
		const workspaceEditingService = accessor.get(IWorkspaceEditingService);
		const contextService = accessor.get(IWorkspaceContextService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const uriIdentityService = accessor.get(IUriIdentityService);
		const storageService = tryGetOptionalService(accessor, IStorageService);
		const fileService = tryGetOptionalService(accessor, IFileService);
		const hostService = tryGetOptionalService(accessor, IHostService);

		const folders = Array.isArray(projectFolders) ? projectFolders : await selectWorkspaceFolders(accessor);
		if (!folders?.length) {
			return;
		}

		const workbenchState = contextService.getWorkbenchState();
		if (isNative && workbenchState !== WorkbenchState.WORKSPACE) {
			const workspace = contextService.getWorkspace();
			const projects = distinct([
				...workspace.folders.map(folder => ({ uri: folder.uri, name: folder.name })),
				...folders.map(uri => ({ uri }))
			], folder => uriIdentityService.extUri.getComparisonKey(folder.uri));
			if (projects.length === workspace.folders.length) {
				return;
			}

			// Keep the project list in a stable application-data workspace file so workspaceStorage never rotates.
			const target = await resolveStableProjectsWorkspaceTarget({
				workspaceId: workspace.id,
				workbenchState,
				environmentService,
				uriIdentityService,
				storageService,
				fileService,
				hostService,
			});
			if (target.openExistingInWindow && hostService && fileService) {
				const merged = await mergeFoldersIntoExistingWorkspaceFile(target.workspaceUri, projects, fileService, uriIdentityService);
				if (merged) {
					if (target.isPrimary && storageService) {
						storageService.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, target.workspaceUri.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
					}
					await hostService.openWindow([{ workspaceUri: target.workspaceUri }], { forceReuseWindow: true });
					return;
				}
			}
			await workspaceEditingService.createAndEnterWorkspace(projects, target.workspaceUri);
			if (target.isPrimary && storageService) {
				storageService.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, target.workspaceUri.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
			}
		} else {
			await workspaceEditingService.addFolders(folders.map(uri => ({ uri })));
		}
	}
});

CommandsRegistry.registerCommand({
	id: SET_ROOT_FOLDER_COMMAND_ID,
	handler: async (accessor) => {
		const workspaceEditingService = accessor.get(IWorkspaceEditingService);
		const contextService = accessor.get(IWorkspaceContextService);

		const folders = await selectWorkspaceFolders(accessor);
		if (!folders?.length) {
			return;
		}

		await workspaceEditingService.updateFolders(0, contextService.getWorkspace().folders.length, folders.map(folder => ({ uri: folder })));
	}
});

async function selectWorkspaceFolders(accessor: ServicesAccessor): Promise<URI[] | undefined> {
	const environmentService = accessor.get(IWorkbenchEnvironmentService);
	if (!environmentService.remoteAuthority && CommandsRegistry.getCommand('workbench.action.aexusCloudHosts.pickProjectFolders')) {
		const commandService = accessor.get(ICommandService);
		return commandService.executeCommand<URI[] | undefined>('workbench.action.aexusCloudHosts.pickProjectFolders', {
			title: localize('addProjectsTitle', "Add Projects"),
		});
	}

	const dialogsService = accessor.get(IFileDialogService);
	const pathService = accessor.get(IPathService);

	const folders = await dialogsService.showOpenDialog({
		openLabel: mnemonicButtonLabel(localize({ key: 'add', comment: ['&& denotes a mnemonic'] }, "&&Add")),
		title: localize('addProjectsTitle', "Add Projects"),
		canSelectFolders: true,
		canSelectMany: true,
		defaultUri: await dialogsService.defaultFolderPath(),
		availableFileSystems: [pathService.defaultUriScheme]
	});

	return folders;
}

CommandsRegistry.registerCommand(PICK_WORKSPACE_FOLDER_COMMAND_ID, async function (accessor, args?: [IPickOptions<IQuickPickItem>, CancellationToken]) {
	const quickInputService = accessor.get(IQuickInputService);
	const labelService = accessor.get(ILabelService);
	const contextService = accessor.get(IWorkspaceContextService);
	const modelService = accessor.get(IModelService);
	const languageService = accessor.get(ILanguageService);

	const folders = contextService.getWorkspace().folders;
	if (!folders.length) {
		return;
	}

	const folderPicks: IQuickPickItem[] = folders.map(folder => {
		const label = folder.name;
		const description = labelService.getUriLabel(dirname(folder.uri), { relative: true });

		return {
			label,
			description: description !== label ? description : undefined, // https://github.com/microsoft/vscode/issues/183418
			folder,
			iconClasses: getIconClasses(modelService, languageService, folder.uri, FileKind.ROOT_FOLDER)
		};
	});

	const options: IPickOptions<IQuickPickItem> = (args ? args[0] : undefined) || Object.create(null);

	if (!options.activeItem) {
		options.activeItem = folderPicks[0];
	}

	if (!options.placeHolder) {
		options.placeHolder = localize('workspaceFolderPickerPlaceholder', "Select workspace folder");
	}

	if (typeof options.matchOnDescription !== 'boolean') {
		options.matchOnDescription = true;
	}

	const token: CancellationToken = (args ? args[1] : undefined) || CancellationToken.None;
	const pick = await quickInputService.pick(folderPicks, options, token);
	if (pick) {
		return folders[folderPicks.indexOf(pick)];
	}

	return;
});

// API Command registration

interface IOpenFolderAPICommandOptions {
	forceNewWindow?: boolean;
	forceReuseWindow?: boolean;
	noRecentEntry?: boolean;
	forceLocalWindow?: boolean;
	forceProfile?: string;
	forceTempProfile?: boolean;
	filesToOpen?: UriComponents[];
}

CommandsRegistry.registerCommand({
	id: 'vscode.openFolder',
	handler: (accessor: ServicesAccessor, uriComponents?: UriComponents, arg?: boolean | IOpenFolderAPICommandOptions) => {
		const commandService = accessor.get(ICommandService);

		// Be compatible to previous args by converting to options
		if (typeof arg === 'boolean') {
			arg = { forceNewWindow: arg };
		}

		// Without URI, ask to pick a folder or workspace to open
		if (!uriComponents) {
			const options: IPickAndOpenOptions = {
				forceNewWindow: arg?.forceNewWindow
			};

			if (arg?.forceLocalWindow) {
				options.remoteAuthority = null;
				options.availableFileSystems = ['file'];
			}

			return commandService.executeCommand('_files.pickFolderAndOpen', options);
		}

		const uri = URI.from(uriComponents, true);

		const options: IOpenWindowOptions = {
			forceNewWindow: arg?.forceNewWindow,
			forceReuseWindow: arg?.forceReuseWindow,
			noRecentEntry: arg?.noRecentEntry,
			remoteAuthority: arg?.forceLocalWindow ? null : undefined,
			forceProfile: arg?.forceProfile,
			forceTempProfile: arg?.forceTempProfile,
		};

		const workspaceToOpen: IWorkspaceToOpen | IFolderToOpen = (hasWorkspaceFileExtension(uri) || uri.scheme === Schemas.untitled) ? { workspaceUri: uri } : { folderUri: uri };
		const filesToOpen: IFileToOpen[] = arg?.filesToOpen?.map(file => ({ fileUri: URI.from(file, true) })) ?? [];
		return commandService.executeCommand('_files.windowOpen', [workspaceToOpen, ...filesToOpen], options);
	},
	metadata: {
		description: 'Open a folder or workspace in the current window or new window depending on the newWindow argument. Note that opening in the same window will shutdown the current extension host process and start a new one on the given folder/workspace unless the newWindow parameter is set to true.',
		args: [
			{
				name: 'uri', description: '(optional) Uri of the folder or workspace file to open. If not provided, a native dialog will ask the user for the folder',
				constraint: (value: unknown) => value === undefined || value === null || value instanceof URI
			},
			{
				name: 'options',
				description: '(optional) Options. Object with the following properties: ' +
					'`forceNewWindow`: Whether to open the folder/workspace in a new window or the same. Defaults to opening in the same window. ' +
					'`forceReuseWindow`: Whether to force opening the folder/workspace in the same window.  Defaults to false. ' +
					'`noRecentEntry`: Whether the opened URI will appear in the \'Open Recent\' list. Defaults to false. ' +
					'`forceLocalWindow`: Whether to force opening the folder/workspace in a local window. Defaults to false. ' +
					'`forceProfile`: The profile to use when opening the folder/workspace. Defaults to the current profile. ' +
					'`forceTempProfile`: Whether to use a temporary profile when opening the folder/workspace. Defaults to false. ' +
					'`filesToOpen`: An array of files to open in the new window. Defaults to an empty array. ' +
					'Note, for backward compatibility, options can also be of type boolean, representing the `forceNewWindow` setting.',
				constraint: (value: unknown) => value === undefined || typeof value === 'object' || typeof value === 'boolean'
			}
		]
	}
});

interface INewWindowAPICommandOptions {
	reuseWindow?: boolean;
	/**
	 * If set, defines the remoteAuthority of the new window. `null` will open a local window.
	 * If not set, defaults to remoteAuthority of the current window.
	 */
	remoteAuthority?: string | null;
}

CommandsRegistry.registerCommand({
	id: 'vscode.newWindow',
	handler: (accessor: ServicesAccessor, options?: INewWindowAPICommandOptions) => {
		const commandService = accessor.get(ICommandService);

		const commandOptions: IOpenEmptyWindowOptions = {
			forceReuseWindow: options?.reuseWindow,
			remoteAuthority: options?.remoteAuthority
		};

		return commandService.executeCommand('_files.newWindow', commandOptions);
	},
	metadata: {
		description: 'Opens an new window depending on the newWindow argument.',
		args: [
			{
				name: 'options',
				description: '(optional) Options. Object with the following properties: ' +
					'`reuseWindow`: Whether to open a new window or the same. Defaults to opening in a new window. ',
				constraint: (value: unknown) => value === undefined || typeof value === 'object'
			}
		]
	}
});

// recent history commands

CommandsRegistry.registerCommand('_workbench.removeFromRecentlyOpened', function (accessor: ServicesAccessor, uri: URI) {
	const workspacesService = accessor.get(IWorkspacesService);
	return workspacesService.removeRecentlyOpened([uri]);
});

CommandsRegistry.registerCommand({
	id: 'vscode.removeFromRecentlyOpened',
	handler: (accessor: ServicesAccessor, path: string | URI): Promise<void> => {
		const workspacesService = accessor.get(IWorkspacesService);

		if (typeof path === 'string') {
			path = path.match(/^[^:/?#]+:\/\//) ? URI.parse(path) : URI.file(path);
		} else {
			path = URI.revive(path); // called from extension host
		}

		return workspacesService.removeRecentlyOpened([path]);
	},
	metadata: {
		description: 'Removes an entry with the given path from the recently opened list.',
		args: [
			{ name: 'path', description: 'URI or URI string to remove from recently opened.', constraint: (value: unknown) => typeof value === 'string' || value instanceof URI }
		]
	}
});

interface RecentEntry {
	uri: URI;
	type: 'workspace' | 'folder' | 'file';
	label?: string;
	remoteAuthority?: string;
}

CommandsRegistry.registerCommand('_workbench.addToRecentlyOpened', async function (accessor: ServicesAccessor, recentEntry: RecentEntry) {
	const workspacesService = accessor.get(IWorkspacesService);
	const uri = recentEntry.uri;
	const label = recentEntry.label;
	const remoteAuthority = recentEntry.remoteAuthority;

	let recent: IRecent | undefined = undefined;
	if (recentEntry.type === 'workspace') {
		const workspace = await workspacesService.getWorkspaceIdentifier(uri);
		recent = { workspace, label, remoteAuthority };
	} else if (recentEntry.type === 'folder') {
		recent = { folderUri: uri, label, remoteAuthority };
	} else {
		recent = { fileUri: uri, label, remoteAuthority };
	}

	return workspacesService.addRecentlyOpened([recent]);
});

CommandsRegistry.registerCommand('_workbench.getRecentlyOpened', async function (accessor: ServicesAccessor) {
	const workspacesService = accessor.get(IWorkspacesService);

	return workspacesService.getRecentlyOpened();
});
