/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { constObservable, waitForState } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastDeepPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IHistoryService } from '../../../../services/history/common/history.js';
import { IFileQuery, ISearchService } from '../../../../services/search/common/search.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IAdeProjectsService } from '../../../ade/common/ade.js';
import { isChatContextPickerPickItem } from '../../../chat/browser/attachments/chatContextPickService.js';
import { IChatWidget } from '../../../chat/browser/chat.js';
import { FilesAndFoldersPickerPick, MAX_CHAT_FILE_COMPLETION_RESULTS, searchFilesAndFolders } from '../../browser/searchChatContext.js';

suite('Search Chat Context', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('Aexus file picks use the session root and follow the secretary project on each opening', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const local = URI.file('/workspace/project');
		const remote = URI.parse('aexus-ssh://qa/another');
		const projects = inst.get(IAdeProjectsService);
		projects.registerProject(local);
		projects.registerProject(remote);
		projects.selectProject(remote);
		let lookups = 0;
		inst.stub(ICommandService, {}, 'executeCommand', async (id: string, resource: URI) => {
			assert.strictEqual(id, 'aexus.agentEngines.info');
			lookups++;
			return { projectUri: local.toJSON(), secretary: resource.path === '/secretary' };
		});
		inst.stub(IHistoryService, { getHistory: () => assert.fail('Aexus must not mix in IDE history') });
		const directories: string[] = [];
		inst.stub(IFileService, {}, 'resolve', async (dir: URI) => {
			directories.push(dir.toString());
			return { children: [{ name: 'sample.ts', resource: URI.joinPath(dir, 'sample.ts'), isDirectory: false }] };
		});
		const searches: string[] = [];
		inst.stub(ISearchService, {}, 'fileSearch', async (query: IFileQuery) => {
			const folder = query.folderQueries[0].folder;
			searches.push(folder.toString());
			return { results: [{ resource: URI.joinPath(folder, 'src', 'sample.ts') }] };
		});
		const picker = inst.createInstance(FilesAndFoldersPickerPick);
		function open(path: string) {
			const { picks } = picker.asPicker(upcastDeepPartial<IChatWidget>({ viewModel: { sessionResource: URI.parse('aexus-codex:/' + path) } }));
			return async (value: string) => {
				const result = await waitForState(picks(constObservable(value), CancellationToken.None), state => !state.busy);
				return result.picks.filter(isChatContextPickerPickItem).map(item => item.asAttachment());
			};
		}
		const session = open('current');
		assert.strictEqual((await session('')).length, 1);
		assert.strictEqual((await session('sample')).length, 1);
		assert.strictEqual(lookups, 1);
		const secretary = open('secretary');
		const file = URI.joinPath(remote, 'src', 'sample.ts');
		assert.deepStrictEqual(await secretary('src/sam'), [{ kind: 'file', id: file.toString(), name: 'sample.ts', value: file }]);
		assert.deepStrictEqual(await secretary('../sam'), []);
		projects.selectProject(local);
		await open('secretary')('sample');
		assert.deepStrictEqual(searches, [local.toString(), local.toString()]);
		assert.deepStrictEqual(directories, [local.toString(), URI.joinPath(remote, 'src').toString()]);
	});

	test('limits file completion search results', async () => {
		const instantiationService = store.add(new TestInstantiationService());
		let actualMaxResults: number | undefined;
		instantiationService.stub(ISearchService, {
			fileSearch: async (query: IFileQuery) => {
				actualMaxResults = query.maxResults;
				return { results: [], messages: [] };
			},
		});

		await searchFilesAndFolders(
			URI.file('/workspace'),
			'file',
			true,
			CancellationToken.None,
			undefined,
			new TestConfigurationService(),
			instantiationService.get(ISearchService),
			MAX_CHAT_FILE_COMPLETION_RESULTS
		);

		assert.strictEqual(actualMaxResults, 100);
	});
});
