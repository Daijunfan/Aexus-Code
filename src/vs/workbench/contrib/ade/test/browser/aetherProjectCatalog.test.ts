/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAetherConnection } from '../../../../../platform/ade/common/aetherTransport.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { AdeProjectsService } from '../../browser/adeProjectsService.js';
import { createCatalogTestConnection } from './aetherCatalogTestConnection.js';

suite('Aether workspace catalog', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('creates, selects, renames and removes a project while preserving its folder', async () => {
		const services = workbenchInstantiationService(undefined, store);
		const connection = createCatalogTestConnection();
		services.stub(IAetherConnection, connection);
		await connection.channel.call('request', { method: 'POST', path: '/api/v1/projects', body: {
			name: 'Separate folder', folder_uri: 'file:///test/other', repo_root: '/test/other', host_id: 'local'
		} });
		const catalog = store.add(services.createInstance(AdeProjectsService));
		const folder = URI.file('/test/engineering');
		await catalog.whenReady();
		assert.strictEqual(catalog.projectPages.length, 0);
		const { meta } = await catalog.createProjectPage(folder, 'Draft');
		assert.strictEqual(catalog.selectedProjectPageId, meta.project_id);
		assert.strictEqual(catalog.getProjectPagesForFolder(folder)[0]?.name, 'Draft');
		const agent = catalog.getAgent('unit-review', meta.project_id);
		assert.deepStrictEqual([agent?.session.resource.scheme, agent?.parentId, agent?.roleSummary, agent?.sessionStarted], ['aether-session', 'root', 'Checks patches', false]);
		await catalog.renameProjectPage(meta.project_id, 'Production');
		assert.strictEqual(catalog.getProjectPage(meta.project_id)?.name, 'Production');
		await catalog.deleteProjectPage(meta.project_id);
		assert.strictEqual(catalog.getProjectPagesForFolder(folder).length, 0);
		assert.ok(catalog.projects.some(project => project.uri.toString() === folder.toString()));
	});
});
