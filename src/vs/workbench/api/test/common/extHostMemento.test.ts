/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../../platform/log/common/log.js';
import { MainContext, MainThreadStorageShape } from '../../common/extHost.protocol.js';
import { ExtensionMemento } from '../../common/extHostMemento.js';
import { ExtHostStorage } from '../../common/extHostStorage.js';
import { TestRPCProtocol } from './testRPCProtocol.js';

suite('Native conversation workspace state', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('fresh tabs ignore the previous conversation, then remember only their own session', async () => {
		const rpc = new TestRPCProtocol();
		const id = 'google.google-antigravity';
		const key = 'lastConversationId';
		let saved = JSON.stringify({ [key]: 'old', other: 'preserved' });
		rpc.set(MainContext.MainThreadStorage, new class extends mock<MainThreadStorageShape>() {
			override async $initializeExtensionStorage() { return saved; }
			override async $setValue(_shared: boolean, _id: string, value: object) { saved = JSON.stringify(value); }
		}());
		const storage = new ExtHostStorage(rpc, new NullLogService());
		const local = store.add(new ExtensionMemento(id, false, storage));
		const global = store.add(new ExtensionMemento(id, true, storage));
		const other = store.add(new ExtensionMemento('other.extension', false, storage));
		await Promise.all([local.whenReady, global.whenReady, other.whenReady]);
		const a = store.add(storage.bindViewKey(id, key, 'aexus.draft.a'));
		assert.strictEqual(local.get(key), undefined);
		assert.strictEqual(local.get(key, 'blank'), 'blank');
		assert.strictEqual(local.get('other'), 'preserved');
		assert.strictEqual(global.get(key), 'old');
		assert.strictEqual(other.get(key), 'old');
		await local.update(key, 'new-a');
		const b = store.add(storage.bindViewKey(id, key, 'aexus.draft.b'));
		a.dispose();
		assert.strictEqual(local.get(key), undefined);
		await local.update(key, 'new-b');
		b.dispose();
		assert.strictEqual(local.get(key), 'old');
		store.add(storage.bindViewKey(id, key, 'aexus.draft.a'));
		assert.strictEqual(local.get(key), 'new-a');
		const reopened = store.add(new ExtensionMemento(id, false, storage));
		await reopened.whenReady;
		assert.strictEqual(reopened.get(key), 'new-a');
		await reopened.update(key, undefined);
		assert.strictEqual(reopened.get(key), undefined);
		assert.strictEqual(JSON.parse(saved)[key], 'old');
	});
});
