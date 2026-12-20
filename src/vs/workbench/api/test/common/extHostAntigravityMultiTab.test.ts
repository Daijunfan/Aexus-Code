/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import type * as vscode from 'vscode';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { configureAntigravityMultiTabApi } from '../../common/extHostWebviewView.js';

suite('Antigravity multi-tab diff isolation and auto-accept', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	function createHarness(initialAutoAccept: boolean) {
		let autoAccept = initialAutoAccept;
		const details = new Map<string, { conversationId?: string }>();
		const deliveredByView = new Map<object, string[][]>();
		const resolvedCalls: Array<{ uri: string; accept: boolean }> = [];
		const fullyResolvedCalls: Array<{ fileUri?: string; strictNav?: boolean }> = [];
		let addAgentEditRawCalls = 0;
		let disposeAllCalls = 0;

		const getCurrentStates = () => [...details.keys()].map(uri => ({
			uri,
			numLinesInserted: 3,
			numLinesDeleted: 1,
			createdByCascade: false,
		}));

		const makeConn = (name: string) => {
			const view = { name } as unknown as vscode.WebviewView;
			deliveredByView.set(view, []);
			return {
				view,
				type: 'main',
				ready: Promise.resolve(),
				api: {
					setFileDiffs: async (payload: { fileDiffs: Array<{ uri: string }> }) => {
						deliveredByView.get(view)!.push(payload.fileDiffs.map(f => f.uri));
					},
				},
			};
		};

		const codePm = makeConn('Code-PM');
		const botPm = makeConn('Bot-PM');

		const manager = {
			activeDiffZoneDetails: details,
			getCurrentStates,
			disposeAllDiffZones: async () => { disposeAllCalls++; details.clear(); },
			handleResolveAllAgentEdits: async (accept: boolean) => {
				for (const uri of [...details.keys()]) {
					resolvedCalls.push({ uri, accept });
					details.delete(uri);
				}
			},
			handleFullyResolvedEdit: async (req: { fileUri?: string; strictNav?: boolean }) => {
				fullyResolvedCalls.push(req);
			},
			resolveEditsInFile: (uri: string, accept: boolean) => {
				resolvedCalls.push({ uri, accept });
				details.delete(uri);
				return [Promise.resolve()];
			},
			fireAgentEditsChanged: () => {
				const all = getCurrentStates();
				for (const conn of api.views) {
					void conn.api.setFileDiffs({ fileDiffs: all });
				}
			},
		};

		const api = {
			views: [codePm],
			agentEditManager: manager,
			seedNewView: async (conn: typeof codePm) => {
				const all = manager.getCurrentStates();
				if (all.length > 0) {
					await conn.api.setFileDiffs({ fileDiffs: all });
				}
			},
			handleDidChangeUrl: async (_conn: typeof codePm, url: { path?: string }) => {
				if (url.path?.startsWith('/c/')) {
					await manager.disposeAllDiffZones();
				}
			},
			addAgentEdit: async (req: { fileUri?: string; conversationId?: string; originalContents?: string; modifiedContents?: string; skipOpen?: boolean; strictNav?: boolean }) => {
				addAgentEditRawCalls++;
				if (req.fileUri) {
					details.set(req.fileUri, { conversationId: req.conversationId });
					manager.fireAgentEditsChanged();
				}
				return {};
			},
			resolveAllAgentEdits: async (req: { accept: boolean }) => {
				await manager.handleResolveAllAgentEdits(req.accept);
				return {};
			},
			requestAgentEditsState: async () => ({ states: manager.getCurrentStates() }),
			requestDiffZonesState: async () => ({ states: manager.getCurrentStates() }),
		};

		const viewConversations = new WeakMap<vscode.WebviewView, string | undefined>();
		viewConversations.set(codePm.view, 'conv-code-pm');
		viewConversations.set(botPm.view, 'conv-bot-pm');

		const patchedApis = new WeakSet<object>();
		const patchedConnections = new WeakSet<object>();
		const configure = () => configureAntigravityMultiTabApi(api, viewConversations, () => autoAccept, patchedApis, patchedConnections);

		return {
			api,
			codePm,
			botPm,
			details,
			deliveredByView,
			resolvedCalls,
			fullyResolvedCalls,
			configure,
			setAutoAccept: (v: boolean) => { autoAccept = v; },
			getAddAgentEditRawCalls: () => addAgentEditRawCalls,
			getDisposeAllCalls: () => disposeAllCalls,
		};
	}

	test('manual review mode strictly isolates fileDiffs and resolveAllAgentEdits per conversation across tabs', async () => {
		const h = createHarness(false);
		h.configure();

		// Code-PM edits a file in Aexus-Code
		await h.api.addAgentEdit({ fileUri: 'file:///Aexus-Code/src/a.ts', conversationId: 'conv-code-pm', originalContents: 'a', modifiedContents: 'b' });
		assert.deepStrictEqual(h.deliveredByView.get(h.codePm.view)!.at(-1), ['file:///Aexus-Code/src/a.ts']);

		// Switch active tab to Bot-PM: seedNewView must NOT leak Code-PM's file to Bot-PM
		h.api.views.splice(0, 1, h.botPm);
		h.configure();
		await h.api.seedNewView(h.botPm);
		assert.deepStrictEqual(h.deliveredByView.get(h.botPm.view)!.at(-1), []);
		assert.deepStrictEqual((await h.api.requestAgentEditsState()).states, []);

		// Background edit from Code-PM while Bot-PM is visible must NOT leak into Bot-PM
		await h.api.addAgentEdit({ fileUri: 'file:///Aexus-Code/src/b.ts', conversationId: 'conv-code-pm', originalContents: 'x', modifiedContents: 'y' });
		assert.deepStrictEqual(h.deliveredByView.get(h.botPm.view)!.at(-1), []);

		// Bot-PM edits its own file; Bot-PM sees ONLY its own file, and Accept All in Bot-PM does NOT resolve Code-PM's files
		await h.api.addAgentEdit({ fileUri: 'file:///Aexus-Bot/src/bot.ts', conversationId: 'conv-bot-pm', originalContents: '1', modifiedContents: '2' });
		assert.deepStrictEqual(h.deliveredByView.get(h.botPm.view)!.at(-1), ['file:///Aexus-Bot/src/bot.ts']);
		await h.api.resolveAllAgentEdits({ accept: true });
		assert.deepStrictEqual(h.resolvedCalls, [{ uri: 'file:///Aexus-Bot/src/bot.ts', accept: true }]);
		assert.strictEqual(h.details.has('file:///Aexus-Code/src/a.ts'), true, 'Code-PM pending diff must remain untouched');
		assert.strictEqual(h.details.has('file:///Aexus-Code/src/b.ts'), true, 'Code-PM pending diff must remain untouched');

		// Navigating URL in Bot-PM must not wipe Code-PM's diff zones
		await h.api.handleDidChangeUrl(h.botPm, { path: '/c/conv-bot-pm-2' });
		assert.strictEqual(h.getDisposeAllCalls(), 0);
		assert.strictEqual(h.details.size, 2);
	});

	test('default auto-accept mode skips pending review zones while keeping strictNav diff viewing working', async () => {
		const h = createHarness(true);
		// Pre-existing restored stale edit on startup
		h.details.set('file:///Aexus-Code/src/stale.ts', { conversationId: 'conv-code-pm' });
		h.configure();
		await Promise.resolve();
		assert.deepStrictEqual(h.resolvedCalls, [{ uri: 'file:///Aexus-Code/src/stale.ts', accept: true }]);

		// Background proactive agent edit is auto-accepted without creating a pending review zone
		await h.api.addAgentEdit({ fileUri: 'file:///Aexus-Code/src/new.ts', conversationId: 'conv-code-pm', originalContents: 'a', modifiedContents: 'b', skipOpen: true, strictNav: false });
		assert.strictEqual(h.getAddAgentEditRawCalls(), 0);
		assert.strictEqual(h.details.size, 0);
		assert.deepStrictEqual((await h.api.requestAgentEditsState()).states, []);

		// Explicit click on a file diff card (strictNav: true) still opens read-only diff via handleFullyResolvedEdit
		await h.api.addAgentEdit({ fileUri: 'file:///Aexus-Code/src/new.ts', conversationId: 'conv-code-pm', originalContents: 'a', modifiedContents: 'b', strictNav: true });
		assert.strictEqual(h.fullyResolvedCalls.length, 1);
		assert.strictEqual(h.fullyResolvedCalls[0].fileUri, 'file:///Aexus-Code/src/new.ts');
	});
});
