/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { buildHubBootstrapRedirect, IAntigravityHubState } from '../../node/antigravityHubDaemon.js';

suite('AntigravityHubDaemon', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const stateV1: IAntigravityHubState = {
		pid: 12345,
		port: 50268,
		serverUrl: 'http://127.0.0.1:50268',
		bootstrapToken: 'aaaa1111bbbb2222',
		binaryPath: '/Users/test/.gemini/bin/agy',
		startedAt: 1000,
	};

	const stateV2SamePort: IAntigravityHubState = {
		...stateV1,
		pid: 23456,
		bootstrapToken: 'cccc3333dddd4444',
		startedAt: 2000,
	};

	const stateV3NewPort: IAntigravityHubState = {
		...stateV2SamePort,
		pid: 34567,
		port: 51999,
		serverUrl: 'http://127.0.0.1:51999',
		bootstrapToken: 'eeee5555ffff6666',
		startedAt: 3000,
	};

	test('bootstraps initial iframe request once and stays idempotent for matching token tag', () => {
		const redirected = buildHubBootstrapRedirect(stateV1, 'http://127.0.0.1:50268/c/conv-1', 'subFrame');
		assert.strictEqual(redirected, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=aaaa1111#t=aaaa1111bbbb2222');

		// Already bootstrapped with current token tag -> no redirect loop
		assert.strictEqual(buildHubBootstrapRedirect(stateV1, redirected!, 'subFrame'), undefined);

		// Non-frame subresources are never redirected
		assert.strictEqual(buildHubBootstrapRedirect(stateV1, 'http://127.0.0.1:50268/app.js', 'script'), undefined);
	});

	test('re-bootstraps iframe with new token after hub respawns on the same port', () => {
		const staleBootUrl = 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=aaaa1111';
		const redirected = buildHubBootstrapRedirect(stateV2SamePort, staleBootUrl, 'subFrame');
		assert.strictEqual(redirected, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=cccc3333#t=cccc3333dddd4444');
	});

	test('rewrites requests from retired hub port to new hub port and token', () => {
		const retired = new Set([50268]);
		const redirected = buildHubBootstrapRedirect(stateV3NewPort, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=cccc3333', 'subFrame', retired);
		assert.strictEqual(redirected, 'http://127.0.0.1:51999/c/conv-1?_aexusBoot=eeee5555#t=eeee5555ffff6666');
	});
});
