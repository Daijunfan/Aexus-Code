/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { ExtensionIdentifier, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { nullExtensionDescription } from '../../../services/extensions/common/extensions.js';
import { ExtHostWebviewViews, rewriteAntigravityWebviewHtml } from '../../common/extHostWebviewView.js';
import type { ExtHostWebviews } from '../../common/extHostWebview.js';
import type { ExtHostStorage } from '../../common/extHostStorage.js';
import type * as extHostProtocol from '../../common/extHost.protocol.js';
import type * as vscode from 'vscode';

suite('Antigravity Webview HTML Origin Rewrite', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('rewrites loopback hub origin across CSP, iframe src, and IFRAME_URL while stripping auth tokens and preserving wildcards', () => {
		const html = [
			`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http://127.0.0.1:49247 https: http:; connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*;">`,
			`<iframe id="jetski-frame" src="http://127.0.0.1:49247/ide?foo=1&amp;token=secret-main&amp;_aexusBoot=boot1&amp;__aexus_boot=oldtag&amp;theme=dark#t=mainFragmentSecret"></iframe>`,
			`<script>let IFRAME_URL = "http://127.0.0.1:49247/ide?foo=1&token=abc&bootstrap_token=xyz&_aexusBoot=boot2&__aexus_boot=tag2&cascadeId=90d5aee5#t=fragSecret2&panel=chat";</script>`,
			`<script>const SLASHLESS = "http://127.0.0.1:49247?token=abc&_aexusBoot=b3&foo=2#t=sec3";</script>`,
			`<a href="http://localhost:3999/status">local dev server</a>`,
		].join('\n');

		const rewritten = rewriteAntigravityWebviewHtml(html, 'http://127.0.0.1:55111/', 'http://127.0.0.1:49247');

		assert.ok(rewritten.includes('frame-src http://127.0.0.1:55111 https: http:;'), 'CSP frame-src origin must be rewritten cleanly');
		assert.ok(rewritten.includes(`connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*;`), 'CSP wildcards must remain untouched');
		assert.ok(rewritten.includes('src="http://127.0.0.1:55111/ide?foo=1&amp;theme=dark"'), 'HTML-encoded iframe src must strip token, _aexusBoot, __aexus_boot, and #t fragment');
		assert.ok(rewritten.includes('let IFRAME_URL = "http://127.0.0.1:55111/ide?foo=1&cascadeId=90d5aee5#panel=chat";'), 'JS IFRAME_URL must strip tokens & boot params while preserving non-token hash params');
		assert.ok(rewritten.includes('const SLASHLESS = "http://127.0.0.1:55111/?foo=2";'), 'slashless query URL must be rewritten and stripped');
		assert.ok(rewritten.includes('href="http://localhost:3999/status"'), 'unrelated loopback port must remain untouched');
		assert.ok(!rewritten.includes('49247'));
		assert.ok(!rewritten.includes('secret-main'));
		assert.ok(!rewritten.includes('bootstrap_token'));
		assert.ok(!rewritten.includes('_aexusBoot'));
		assert.ok(!rewritten.includes('__aexus_boot'));
		assert.ok(!rewritten.includes('mainFragmentSecret'));
		assert.ok(!rewritten.includes('fragSecret2'));
		assert.ok(!rewritten.includes('sec3'));

		// Without defaultServerUrl, main hub port is inferred strictly from jetski-frame / IFRAME_URL, still leaving localhost:3999 untouched.
		const inferred = rewriteAntigravityWebviewHtml(html, 'http://127.0.0.1:55111');
		assert.ok(inferred.includes('src="http://127.0.0.1:55111/ide?foo=1&amp;theme=dark"'));
		assert.ok(inferred.includes('href="http://localhost:3999/status"'));

		// data-src on jetski-frame must NEVER be matched as src= when inferring main hub port.
		const dataSrcHtml = `<iframe id="jetski-frame" data-src="http://localhost:3999/status" src="http://127.0.0.1:49247/ide?token=tok"></iframe>`;
		const dataSrcRewritten = rewriteAntigravityWebviewHtml(dataSrcHtml, 'http://127.0.0.1:55111');
		assert.ok(dataSrcRewritten.includes('data-src="http://localhost:3999/status"'), 'data-src unrelated loopback URL must remain untouched');
		assert.ok(dataSrcRewritten.includes('src="http://127.0.0.1:55111/ide"'), 'real src on jetski-frame must be rewritten');

		// Unrelated HTML without defaultServerUrl or jetski-frame/IFRAME_URL is left completely untouched.
		const unrelated = `<a href="http://localhost:3999/status">status</a>`;
		assert.strictEqual(rewriteAntigravityWebviewHtml(unrelated, 'http://127.0.0.1:55111'), unrelated);
	});

	test('unwraps /auth/bootstrap redirect and next parameters cleanly and rejects external open redirects', () => {
		const html = [
			`<iframe id="jetski-frame" src="http://127.0.0.1:49247/auth/bootstrap?token=abc&amp;redirect=%2Fide%3Fc%3D1%26bootstrap_token%3Dstale"></iframe>`,
			`<script>let IFRAME_URL = "http://localhost:49247/auth/bootstrap?token=def&next=%2Fjetski%3Ftheme%3Ddark";</script>`,
			`<a id="same-hub" href="http://127.0.0.1:49247/auth/bootstrap?token=ok&redirect=http%3A%2F%2F127.0.0.1%3A49247%2Fide%3Fc%3D2"></a>`,
			`<a id="other-loopback" href="http://127.0.0.1:49247/auth/bootstrap?token=no&redirect=http%3A%2F%2Flocalhost%3A3999%2Fstatus"></a>`,
			`<a id="external" href="http://127.0.0.1:49247/auth/bootstrap?token=bad&redirect=https%3A%2F%2Fevil.com%2Fphish"></a>`,
		].join('\n');

		const rewritten = rewriteAntigravityWebviewHtml(html, 'http://127.0.0.1:55111');

		assert.ok(rewritten.includes('src="http://127.0.0.1:55111/ide?c=1"'), 'redirect bootstrap wrapper must unwrap to target origin path without stale tokens');
		assert.ok(rewritten.includes('let IFRAME_URL = "http://127.0.0.1:55111/jetski?theme=dark";'), 'next bootstrap wrapper must unwrap to target origin path');
		assert.ok(rewritten.includes('id="same-hub" href="http://127.0.0.1:55111/ide?c=2"'), 'same main-hub absolute redirect must unwrap cleanly');
		assert.ok(!rewritten.includes('id="other-loopback" href="http://127.0.0.1:55111/status"'), 'unrelated loopback port redirect must NOT be unwrapped onto target hub');
		assert.ok(!rewritten.includes('href="https://evil.com'), 'external redirect target must never become the rewritten URL origin');
		assert.ok(!rewritten.includes('token=bad'));
	});

	test('rejects non-loopback or invalid targetServerUrl and returns HTML unchanged', () => {
		const html = `<iframe id="jetski-frame" src="http://127.0.0.1:49247/ide?foo=1&token=abc"></iframe>`;

		for (const badTarget of [
			'https://evil.com',
			'https://127.0.0.1:55111',
			'http://127.0.0.1.evil.com:55111',
			'http://192.168.1.5:55111',
			'http://127.0.0.1:55111/extra-path',
			'javascript:alert(1)',
			'',
		]) {
			assert.strictEqual(rewriteAntigravityWebviewHtml(html, badTarget), html, `must reject invalid target: ${badTarget}`);
		}
	});

	test('ExtHostWebviewViews.$resolveWebviewView rewrites html only for the tab carrying aexusServerUrl and strips state', async () => {
		const writtenHtml = new Map<string, string>();

		class FakeExtHostWebview {
			#html = '';
			constructor(private readonly handle: string) { }
			get html(): string { return this.#html; }
			set html(value: string) {
				this.#html = value;
				writtenHtml.set(this.handle, value);
			}
			dispose(): void { }
		}

		const fakeExtHostWebviews = {
			createNewWebview: (handle: string) => new FakeExtHostWebview(handle),
			deleteWebview: () => { },
		} as unknown as ExtHostWebviews;

		const fakeProxy = {
			$registerWebviewViewProvider: () => { },
			$unregisterWebviewViewProvider: () => { },
			$setWebviewViewTitle: () => { },
			$setWebviewViewDescription: () => { },
			$setWebviewViewBadge: () => { },
			$show: () => { },
		} as unknown as extHostProtocol.MainThreadWebviewViewsShape;

		const fakeRpc = {
			getProxy: () => fakeProxy,
		} as unknown as extHostProtocol.IMainContext;

		const fakeStorage = {
			bindViewKey: () => ({ dispose: () => { } }),
		} as unknown as ExtHostStorage;

		const views = new ExtHostWebviewViews(fakeRpc, fakeExtHostWebviews, fakeStorage);
		const agyExt: IExtensionDescription = {
			...nullExtensionDescription,
			identifier: new ExtensionIdentifier('google.google-antigravity'),
			version: '1.14.0',
		};

		const receivedStates: Array<unknown> = [];
		const sampleHtml = `<meta http-equiv="Content-Security-Policy" content="frame-src http://127.0.0.1:49247 https: http:;"><iframe id="jetski-frame" src="http://127.0.0.1:49247/ide?token=mainTok&amp;c=1"></iframe>`;
		const reg = views.registerWebviewViewProvider(agyExt, 'antigravity.panel', {
			resolveWebviewView: (view: vscode.WebviewView, context: vscode.WebviewViewResolveContext) => {
				receivedStates.push(context.state);
				view.webview.html = sampleHtml;
			},
		});

		try {
			await views.$resolveWebviewView('handle-cli', 'antigravity.panel', 'Nexus-PM', {
				aexusConversationId: '90d5aee5-4c4b-4615-8824-fd7023c1f0dd',
				aexusServerUrl: 'http://127.0.0.1:55111',
			}, CancellationToken.None);

			await views.$resolveWebviewView('handle-ide', 'antigravity.panel', 'IDE Session', {
				aexusConversationId: '11111111-2222-3333-4444-555555555555',
			}, CancellationToken.None);

			assert.deepStrictEqual(receivedStates, [undefined, undefined], 'internal aexus state keys must be stripped before provider receives state');

			const cliHtml = writtenHtml.get('handle-cli')!;
			assert.ok(cliHtml.includes('http://127.0.0.1:55111/ide?c=1'), 'CLI tab must rewrite iframe origin to CLI hub and strip main token');
			assert.ok(!cliHtml.includes('49247'));

			const ideHtml = writtenHtml.get('handle-ide')!;
			assert.strictEqual(ideHtml, sampleHtml, 'IDE tab must keep original main-hub HTML untouched');
		} finally {
			await views.$disposeWebviewView('handle-cli');
			await views.$disposeWebviewView('handle-ide');
			reg.dispose();
		}
	});
});
