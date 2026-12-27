/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { isNative } from '../../../../base/common/platform.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IOpenedMainWindow, IOpenWindowOptions, IWindowOpenable } from '../../../../platform/window/common/window.js';
import { IWorkspaceContextService, toWorkspaceFolder, WorkbenchState } from '../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../platform/workspace/test/common/testWorkspace.js';
import {
	ADD_ROOT_FOLDER_COMMAND_ID,
	ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY,
	rememberPrimaryProjectsWorkspaceIfManaged,
	resolveStableProjectsWorkspaceTarget,
} from '../../../browser/actions/workspaceCommands.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IWorkspaceEditingService } from '../../../services/workspaces/common/workspaceEditing.js';
import { TestContextService } from '../../common/workbenchTestServices.js';
import { TestEnvironmentService, workbenchInstantiationService } from '../workbenchTestServices.js';

suite('Project folders', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const first = URI.file('/projects/first');
	const second = URI.file('/projects/second');

	function setup(
		workspace: Workspace,
		selected?: URI[],
		options?: {
			existingFiles?: Map<string, string>;
			openWindows?: IOpenedMainWindow[];
			storedPrimaryUri?: URI;
		},
	) {
		const created: { folders: string[]; path: URI | undefined }[] = [];
		const added: string[][] = [];
		const openedWindows: { toOpen: IWindowOpenable[]; options?: IOpenWindowOptions }[] = [];
		const files = options?.existingFiles ?? new Map<string, string>();
		const instantiationService = workbenchInstantiationService(undefined, store);
		const storage = instantiationService.get(IStorageService);
		if (options?.storedPrimaryUri) {
			storage.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, options.storedPrimaryUri.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
		}
		instantiationService.stub(IWorkspaceContextService, new TestContextService(workspace));
		instantiationService.stub(IFileDialogService, {
			defaultFolderPath: async () => first,
			showOpenDialog: async () => selected,
		});
		instantiationService.stub(IFileService, {
			exists: async (resource: URI) => files.has(resource.toString()),
			readFile: async (resource: URI) => {
				const content = files.get(resource.toString());
				if (content === undefined) {
					throw new Error('ENOENT');
				}
				return { value: VSBuffer.fromString(content) };
			},
			writeFile: async (resource: URI, buffer: VSBuffer) => {
				files.set(resource.toString(), buffer.toString());
				return undefined;
			},
		} as unknown as IFileService);
		instantiationService.stub(IHostService, {
			getWindows: async () => options?.openWindows ?? [],
			openWindow: async (toOpen: IWindowOpenable[], openOptions?: IOpenWindowOptions) => {
				openedWindows.push({ toOpen, options: openOptions });
			},
		} as unknown as IHostService);
		instantiationService.stub(IWorkspaceEditingService, {
			createAndEnterWorkspace: async (folders, path) => { created.push({ folders: folders.map(folder => folder.uri.toString()), path }); },
			addFolders: async folders => { added.push(folders.map(folder => folder.uri.toString())); },
		});
		const add = (folders?: URI[]) => instantiationService.invokeFunction(CommandsRegistry.getCommand(ADD_ROOT_FOLDER_COMMAND_ID)!.handler, folders);
		return { created, added, openedWindows, files, storage, add };
	}

	test('adds selected projects to an existing workspace without replacing it', async () => {
		const { created, added, add } = setup(new Workspace('existing', [toWorkspaceFolder(first)], URI.file('/projects.code-workspace')));
		await add([second]);
		assert.deepStrictEqual({ created, added }, { created: [], added: [[second.toString()]] });
	});

	test('canceling the project picker keeps the workspace unchanged', async () => {
		const { created, added, add } = setup(new Workspace('empty'), undefined);
		await add();
		assert.deepStrictEqual({ created, added }, { created: [], added: [] });
	});

	(isNative ? test : test.skip)('saves the first project list in a deterministic default workspace and persists primary URI', async () => {
		const { created, added, storage, add } = setup(new Workspace('empty'), [first, second]);
		await add();
		const expectedPath = joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'default', 'projects.code-workspace');
		assert.deepStrictEqual({ created, added }, {
			created: [{ folders: [first.toString(), second.toString()], path: expectedPath }],
			added: [],
		});
		assert.strictEqual(storage.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE), expectedPath.toString());
	});

	(isNative ? test : test.skip)('keeps the current folder when adding another project and ignores duplicates', async () => {
		const { created, added, add } = setup(new Workspace('single', [toWorkspaceFolder(first)]));
		await add([first]);
		await add([first, second, second]);
		assert.deepStrictEqual({ created, added }, {
			created: [{ folders: [first.toString(), second.toString()], path: joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'default', 'projects.code-workspace') }],
			added: [],
		});
	});

	(isNative ? test : test.skip)('reopens existing primary workspace via hostService.openWindow instead of clobbering workspaceStorage', async () => {
		const primaryUri = joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'default', 'projects.code-workspace');
		const existingFiles = new Map([[primaryUri.toString(), JSON.stringify({ folders: [{ path: first.fsPath }] })]]);
		const { created, openedWindows, files, add } = setup(new Workspace('empty-relaunch'), [second], { existingFiles });
		await add();
		assert.deepStrictEqual(created, []);
		assert.strictEqual(openedWindows.length, 1);
		assert.deepStrictEqual(openedWindows[0].options, { forceReuseWindow: true });
		assert.strictEqual((openedWindows[0].toOpen[0] as { workspaceUri: URI }).workspaceUri.toString(), primaryUri.toString());
		const updated = JSON.parse(files.get(primaryUri.toString())!) as { folders: Array<{ path?: string }> };
		assert.deepStrictEqual(updated.folders.map(f => f.path), [first.fsPath, second.fsPath]);
	});

	(isNative ? test : test.skip)('falls back to per-window workspace when primary workspace is already open in another window', async () => {
		const primaryUri = joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'legacy-primary', 'projects.code-workspace');
		const { created, openedWindows, storage, add } = setup(new Workspace('window-2'), [first], {
			storedPrimaryUri: primaryUri,
			openWindows: [{
				id: 1,
				title: 'Primary',
				filename: primaryUri.fsPath,
				dirty: false,
				workspace: { id: 'legacy-primary', configPath: primaryUri },
			}],
		});
		await add();
		assert.deepStrictEqual(openedWindows, []);
		assert.deepStrictEqual(created, [{
			folders: [first.toString()],
			path: joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'window-2', 'projects.code-workspace'),
		}]);
		// Must never overwrite the canonical primary workspace URI.
		assert.strictEqual(storage.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE), primaryUri.toString());
	});

	test('resolveStableProjectsWorkspaceTarget uses default primary URI, migrates managed URI, opens existing file on empty boot, and falls back on multi-window collision', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const uriIdentityService = inst.get(IUriIdentityService);
		const defaultPrimary = joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'default', 'projects.code-workspace');
		const legacyPrimary = joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', '1760000000', 'projects.code-workspace');

		// 1. Fresh install resolves deterministic Projects/default/projects.code-workspace (never workspaceId).
		const freshTarget = await resolveStableProjectsWorkspaceTarget({
			workspaceId: 'ephemeral-ts-1',
			workbenchState: WorkbenchState.EMPTY,
			environmentService: TestEnvironmentService,
			uriIdentityService,
			storageService: storage,
			fileService: { exists: async () => false } as unknown as IFileService,
			hostService: { getWindows: async () => [] } as unknown as IHostService,
		});
		assert.strictEqual(freshTarget.workspaceUri.toString(), defaultPrimary.toString());
		assert.strictEqual(freshTarget.openExistingInWindow, false);
		assert.strictEqual(freshTarget.isPrimary, true);

		// 2. Existing managed workspace URI is remembered once into StorageScope.PROFILE without being overwritten by secondary windows.
		rememberPrimaryProjectsWorkspaceIfManaged(legacyPrimary, TestEnvironmentService, storage, uriIdentityService);
		assert.strictEqual(storage.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE), legacyPrimary.toString());
		rememberPrimaryProjectsWorkspaceIfManaged(defaultPrimary, TestEnvironmentService, storage, uriIdentityService);
		assert.strictEqual(storage.get(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, StorageScope.PROFILE), legacyPrimary.toString());

		// 3. Empty window with existing primary workspace on disk requests openExistingInWindow (avoids clobbering workspaceStorage).
		const reopenTarget = await resolveStableProjectsWorkspaceTarget({
			workspaceId: 'ephemeral-ts-2',
			workbenchState: WorkbenchState.EMPTY,
			environmentService: TestEnvironmentService,
			uriIdentityService,
			storageService: storage,
			fileService: { exists: async (uri: URI) => uri.toString() === legacyPrimary.toString() } as unknown as IFileService,
			hostService: { getWindows: async () => [] } as unknown as IHostService,
		});
		assert.strictEqual(reopenTarget.workspaceUri.toString(), legacyPrimary.toString());
		assert.strictEqual(reopenTarget.openExistingInWindow, true);
		assert.strictEqual(reopenTarget.isPrimary, true);

		// 4. Multi-window collision falls back to per-window Projects/<workspaceId>/projects.code-workspace without stealing primary.
		const multiWindowTarget = await resolveStableProjectsWorkspaceTarget({
			workspaceId: 'window-secondary',
			workbenchState: WorkbenchState.EMPTY,
			environmentService: TestEnvironmentService,
			uriIdentityService,
			storageService: storage,
			fileService: { exists: async () => true } as unknown as IFileService,
			hostService: {
				getWindows: async () => [{
					id: 1,
					title: 'Primary',
					filename: legacyPrimary.fsPath,
					dirty: false,
					workspace: { id: '1760000000', configPath: legacyPrimary },
				}],
			} as unknown as IHostService,
		});
		assert.strictEqual(
			multiWindowTarget.workspaceUri.toString(),
			joinPath(TestEnvironmentService.untitledWorkspacesHome, '..', 'Projects', 'window-secondary', 'projects.code-workspace').toString(),
		);
		assert.strictEqual(multiWindowTarget.openExistingInWindow, false);
		assert.strictEqual(multiWindowTarget.isPrimary, false);
	});
});
