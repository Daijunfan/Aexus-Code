/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../base/common/uri.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { ExtensionIdentifier, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { NullLogService } from '../../../../platform/log/common/log.js';
import { AbstractExtensionService } from '../../../services/extensions/common/abstractExtensionService.js';
import { shouldDeferStartupFinishedActivation } from '../../../services/extensions/common/codingAgentExtensions.js';
import { ExtensionActivationReason, nullExtensionDescription } from '../../../services/extensions/common/extensions.js';
import { AbstractExtHostExtensionService } from '../../common/extHostExtensionService.js';
import { IExtHostFileSystemInfo } from '../../common/extHostFileSystemInfo.js';
import { IExtHostInitDataService } from '../../common/extHostInitDataService.js';
import { IURITransformerService } from '../../common/extHostUriTransformerService.js';
import { ExtHostWorkspace } from '../../common/extHostWorkspace.js';
import { TestRPCProtocol } from '../common/testRPCProtocol.js';

suite('Coding agent activation', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const startup = 'onStartupFinished';
	const openCode = { ...nullExtensionDescription, identifier: new ExtensionIdentifier('Zgy.OpenCode-vscode-ui') };

	test('only skips automatic startup for OpenCode UI and Kilo', async () => {
		const activated: string[] = [];
		const host: Pick<AbstractExtHostExtensionService, '$activate'> & { _activateOneStartupFinished(desc: IExtensionDescription, event: string): void } = Object.assign(Object.create(AbstractExtHostExtensionService.prototype), {
			_readyToRunExtensions: { wait: async () => { } },
			_myRegistry: { getExtensionDescription: () => openCode },
			_activator: { activateById: async (id: ExtensionIdentifier) => activated.push(id.value) }
		});
		const immediate = ['Anthropic.claude-code', 'openai.chatgpt', 'google.google-antigravity', 'saoudrizwan.claude-dev', 'aexus.aexus-agents', 'sst-dev.opencode', 'other.extension'];
		for (const id of [...immediate, openCode.identifier.value, 'Kilocode.kilo-code']) {
			assert.strictEqual(shouldDeferStartupFinishedActivation(id), !immediate.includes(id));
			host._activateOneStartupFinished({ ...nullExtensionDescription, identifier: new ExtensionIdentifier(id) }, startup);
		}
		assert.deepStrictEqual(activated, immediate);
		const extensionId = openCode.identifier;
		assert.ok(await host.$activate(extensionId, { extensionId, activationEvent: startup, startup: false }));
		assert.strictEqual(activated.at(-1), extensionId.value);
	});

	test('new extensions skip startup replay but still match later requested events', async () => {
		const activated: string[] = [];
		const events = ['onCommand:open', 'onUri', 'onView:agent', 'onWebviewPanel:agent', 'onCustomEditor:agent'];
		const service: { _activateAddedExtensionIfNeeded(desc: IExtensionDescription): Promise<void> } = Object.assign(Object.create(AbstractExtensionService.prototype), {
			_activationEventReader: { readActivationEvents: (desc: IExtensionDescription) => desc.activationEvents },
			_allRequestedActivateEvents: new Set([startup, ...events]),
			_extensionHostManagers: [{ activate: (_id: ExtensionIdentifier, reason: ExtensionActivationReason) => activated.push(reason.activationEvent) }]
		});
		await service._activateAddedExtensionIfNeeded({ ...openCode, activationEvents: [startup] });
		for (const event of events) {
			await service._activateAddedExtensionIfNeeded({ ...openCode, activationEvents: [startup, event] });
		}
		await service._activateAddedExtensionIfNeeded({ ...nullExtensionDescription, activationEvents: [startup] });
		assert.deepStrictEqual(activated, [...events, startup]);
	});

	test('OpenCode sees at most one explicitly bound folder across 20 switches and unbinds', () => {
		const folders = Array.from({ length: 27 }, (_, index) => ({ uri: URI.file('/projects/' + index), name: String(index), index }));
		const data = { id: 'projects', name: 'Projects', folders };
		const ws = new ExtHostWorkspace(
			new TestRPCProtocol(),
			new class extends mock<IExtHostInitDataService>() { override workspace = data; },
			new class extends mock<IExtHostFileSystemInfo>() { override getCapabilities() { return undefined; } },
			new NullLogService(),
			new class extends mock<IURITransformerService>() { }
		);
		ws.$initializeWorkspace(data, true);
		const changes: string[][] = [];
		disposables.add(ws.getWorkspaceFoldersEvent(openCode)(e => changes.push([...e.removed.map(f => '-' + f.name), ...e.added.map(f => '+' + f.name)])));
		const id = openCode.identifier.value.toLowerCase();
		for (const folder of folders.slice(0, 20)) {
			ws.$acceptCodingAgentProject(folders[26].uri);
			assert.deepStrictEqual(ws.getWorkspaceFolders(openCode), []);
			assert.strictEqual(ws.getWorkspaceFolder(folder.uri, false, openCode), undefined);
			ws.$acceptCodingAgentProject(folder.uri, id);
			ws.$acceptCodingAgentProject(undefined);
			assert.deepStrictEqual(ws.getWorkspaceFolders(openCode), [{ ...folder, index: 0 }]);
			assert.strictEqual(ws.getWorkspaceFolders(nullExtensionDescription)?.length, 27);
			ws.$acceptCodingAgentProject(undefined, id);
			ws.$acceptCodingAgentProject(undefined, id);
		}
		assert.deepStrictEqual(changes, folders.slice(0, 20).flatMap(f => [['+' + f.name], ['-' + f.name]]));
	});
});
