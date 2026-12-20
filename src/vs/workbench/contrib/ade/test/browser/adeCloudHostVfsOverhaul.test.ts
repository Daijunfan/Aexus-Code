/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append, Dimension } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { consumeStream } from '../../../../../base/common/stream.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import {
	AEXUS_SSH_SCHEME,
	deriveCloneFolderName,
	formatCloudHostTelemetryLine,
	IAdeCloudHostBackendService,
	IAdeRemoteBatchProbeResult,
	IAdeRemoteBatchProbeSpec,
	IAdeRemoteDirEntry,
	IAdeRemoteFileChunk,
	IAdeRemoteFileStat,
	parseSshCommandString,
} from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import {
	FileChangeType,
	FileSystemProviderCapabilities,
	FileSystemProviderErrorCode,
	FileType,
	IFileSystemProviderError,
} from '../../../../../platform/files/common/files.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { AexusWorkViewContext } from '../../../../services/workView/common/workView.js';
import { TestEditorGroupView, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID, IAdeEditorService } from '../../common/ade.js';
import { AdeEditorService } from '../../browser/adeEditorService.js';
import '../../browser/adeProjectsView.js';
import {
	AexusSshFileSystemProvider,
	computeWatchSignatureChange,
} from '../../browser/adeCloudHostFileSystemProvider.js';
import {
	AdeCloudHostsEditorInput,
	AdeCloudHostsEditorPane,
	computeCloudHostKpis,
	formatCloudHostAuthLabel,
	validateCloudHostDraft,
} from '../../browser/adeCloudHostsEditorPane.js';

function cloudUri(authority: string, path: string): URI {
	return URI.from({ scheme: AEXUS_SSH_SCHEME, authority, path });
}

suite('AexusSshFileSystemProvider P0-A VFS Overhaul', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('Manage Cloud Hosts makes room on open and resize without fighting manual sidebar toggles', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const root = append(mainWindow.document.body, $('.monaco-workbench'));
		root.style.cssText = 'display:flex; height:550px; overflow:hidden';
		store.add({ dispose: () => root.remove() });
		const projects = append(root, $('.part.sidebar'));
		const editor = append(root, $('.part.editor'));
		editor.style.cssText = 'flex:1; min-width:0';
		const sessions = append(root, $('.part.auxiliarybar'));
		const sidebars = new Map<Parts, HTMLElement>([[Parts.SIDEBAR_PART, projects], [Parts.AUXILIARYBAR_PART, sessions]]);
		const resize = store.add(new Emitter<Dimension>());
		instantiation.stub(IWorkbenchLayoutService, {
			onDidLayoutMainContainer: resize.event,
			get mainContainerDimension() { return new Dimension(root.clientWidth, root.clientHeight); },
			getSize: part => {
				assert.strictEqual(part, Parts.EDITOR_PART);
				return new Dimension(editor.clientWidth, editor.clientHeight);
			},
			isVisible: part => !!sidebars.get(part)?.offsetWidth,
			setPartHidden: (hidden, part) => { sidebars.get(part)!.style.display = hidden ? 'none' : ''; },
		});
		const work = AexusWorkViewContext.bindTo(instantiation.get(IContextKeyService));
		instantiation.stub(ICommandService, {
			executeCommand: async <T>(id: string) => {
				assert.strictEqual(id, 'workbench.action.aexus.switchToBuild');
				work.set(false);
				return undefined as T;
			},
		});
		instantiation.stub(IAdeCloudHostBackendService, { onDidChangeHosts: Event.None, listHosts: async () => [] });
		instantiation.stub(IClipboardService, {});
		const group = new TestEditorGroupView(1);
		instantiation.stub(IEditorGroupsService, { groups: [group] });
		const pane = store.add(instantiation.createInstance(AdeCloudHostsEditorPane, group));
		pane.create(editor);
		instantiation.stub(IEditorService, 'openEditor', async (input: AdeCloudHostsEditorInput) => {
			assert.ok(input instanceof AdeCloudHostsEditorInput);
			if (!group.editors.length) {
				group.editors = [store.add(input)];
				await pane.setInput(input, {}, {}, CancellationToken.None);
			}
			assert.strictEqual(input, group.editors[0]);
			pane.setVisible(true);
			pane.layout(new Dimension(editor.clientWidth, editor.clientHeight));
			return pane;
		});
		instantiation.set(IAdeEditorService, store.add(instantiation.createInstance(AdeEditorService)));
		const manage = CommandsRegistry.getCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID)!;
		const assertStudio = (expectedWidth: number) => {
			const studio = editor.querySelector('.ade-ch-console')!.getBoundingClientRect();
			assert.strictEqual(studio.width, expectedWidth);
			assert.ok(studio.width >= 260 && studio.right <= root.getBoundingClientRect().right);
			for (const selector of ['.ade-ch-new-host', '.ade-ch-empty-actions .primary', '.ade-ch-empty-actions .ade-ch-btn:last-child']) {
				const button = editor.querySelector<HTMLButtonElement>(selector)!;
				const rect = button.getBoundingClientRect();
				assert.ok(!button.disabled && rect.width > 0 && rect.height > 0 && rect.left >= studio.left && rect.right <= studio.right && rect.bottom <= studio.bottom, selector);
			}
		};
		const resizeWindow = (width: number) => {
			root.style.width = width + 'px';
			resize.fire(new Dimension(width, root.clientHeight));
			pane.layout(new Dimension(editor.clientWidth, editor.clientHeight));
		};
		for (const [width, sidebar, expectedWidth] of [[360, 250, 360], [500, 250, 500], [800, 250, 550], [720, 200, 320], [1440, 250, 940]]) {
			root.style.width = width + 'px';
			projects.style.cssText = sessions.style.cssText = `flex:0 0 ${sidebar}px`;
			assert.strictEqual(editor.clientWidth, Math.max(0, width - 2 * sidebar));
			work.set(width === 500);
			await instantiation.invokeFunction(manage.handler);
			assert.strictEqual(work.get(), false);
			assertStudio(expectedWidth);
		}

		// The 1440px Studio stays open throughout. Do not invoke Manage again.
		resizeWindow(1440);
		resizeWindow(720);
		assert.strictEqual(editor.clientWidth, 220);
		resizeWindow(500);
		assertStudio(500);
		projects.style.display = '';
		resizeWindow(500);
		assert.strictEqual(projects.offsetWidth, 250);
		resizeWindow(360);
		assertStudio(360);

		pane.setVisible(false);
		resizeWindow(1440);
		projects.style.display = sessions.style.display = '';
		resizeWindow(360);
		assert.strictEqual(editor.clientWidth, 0);
	});

	test('Cloud Host Studio fits header, filters and first-run actions at 360px', () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IAdeCloudHostBackendService, { onDidChangeHosts: Event.None });
		instantiation.stub(IClipboardService, {});
		const pane = store.add(instantiation.createInstance(AdeCloudHostsEditorPane, upcastPartial<IEditorGroup>({})));
		const root = append(mainWindow.document.body, $('.monaco-workbench'));
		store.add({ dispose: () => root.remove() });
		pane.create(root);
		const studio = root.querySelector<HTMLElement>('.ade-ch-console')!;
		assert.ok(pane.minimumWidth <= 360 - 174);
		for (const width of [360, 220, 186, pane.minimumWidth]) {
			pane.layout(new Dimension(width, 550));
			const bounds = studio.getBoundingClientRect();
			assert.strictEqual(bounds.width, width);
			for (const selector of ['.ade-ch-header', '.ade-ch-toolbar', '.ade-ch-main', '.ade-ch-new-host', '.ade-ch-empty-actions', '.ade-ch-empty-actions .primary']) {
				const item = studio.querySelector<HTMLElement>(selector)!;
				const rect = item.getBoundingClientRect();
				assert.ok(rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right, selector);
				assert.ok(item.scrollWidth <= item.clientWidth, selector);
			}
		}
	});

	test('SWR cache serves fresh hits within 2000ms, singleflights concurrent calls, and synchronously invalidates parent dir on mutations', async () => {
		let now = 1_000;
		let statCalls = 0;
		let readdirCalls = 0;
		const firstStatGate = new DeferredPromise<IAdeRemoteFileStat>();
		let currentStat: IAdeRemoteFileStat = { type: 'file', ctime: 1, mtime: 100, size: 10 };
		let currentDir: readonly IAdeRemoteDirEntry[] = [{ name: 'a.ts', type: 'file' }];

		const backend = upcastPartial<IAdeCloudHostBackendService>({
			remoteStat: async () => {
				statCalls++;
				if (statCalls === 1) {
					return firstStatGate.p;
				}
				return currentStat;
			},
			remoteReadDir: async () => {
				readdirCalls++;
				return currentDir;
			},
			remoteWriteFile: async () => undefined,
			remoteMkdir: async () => undefined,
			remoteDelete: async () => undefined,
			remoteRename: async () => undefined,
		});

		const provider = store.add(new AexusSshFileSystemProvider(backend, {
			cacheFreshTtlMs: 2_000,
			cacheStaleTtlMs: 10_000,
			now: () => now,
		}));

		const fileUri = cloudUri('gpu-1', '/srv/app/a.ts');
		const dirUri = cloudUri('gpu-1', '/srv/app');

		// 1. Singleflight: 3 concurrent stat calls coalesce into 1 backend RPC
		const p1 = provider.stat(fileUri);
		const p2 = provider.stat(fileUri);
		const p3 = provider.stat(fileUri);
		assert.strictEqual(statCalls, 1);
		firstStatGate.complete({ type: 'file', ctime: 1, mtime: 100, size: 10 });
		const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
		assert.strictEqual(r1.size, 10);
		assert.strictEqual(r2.size, 10);
		assert.strictEqual(r3.size, 10);

		// 2. Fresh cache hit within 2000ms -> still 1 backend RPC
		now += 1_500;
		const cached = await provider.stat(fileUri);
		assert.strictEqual(cached.size, 10);
		assert.strictEqual(statCalls, 1);

		// 3. Stale-while-revalidate between 2000ms and 10000ms -> returns stale immediately & refreshes in background
		currentStat = { type: 'file', ctime: 1, mtime: 200, size: 42 };
		now += 1_000; // age = 2500ms
		const staleResult = await provider.stat(fileUri);
		assert.strictEqual(staleResult.size, 10, 'SWR returns stale value immediately');
		assert.strictEqual(statCalls, 2, 'SWR triggers background revalidation');
		await Promise.resolve();
		await Promise.resolve();
		const refreshed = await provider.stat(fileUri);
		assert.strictEqual(refreshed.size, 42, 'subsequent stat sees refreshed value');
		assert.strictEqual(statCalls, 2);

		// 4. Parent dir cache is synchronously invalidated on writeFile / mkdir / delete
		const dir1 = await provider.readdir(dirUri);
		assert.deepStrictEqual(dir1, [['a.ts', FileType.File]]);
		assert.strictEqual(readdirCalls, 1);

		// Within 2000ms -> cached
		await provider.readdir(dirUri);
		assert.strictEqual(readdirCalls, 1);

		// Mutate child file -> parent dir readdir cache must be invalidated immediately
		currentDir = [{ name: 'a.ts', type: 'file' }, { name: 'b.ts', type: 'file' }];
		await provider.writeFile(cloudUri('gpu-1', '/srv/app/b.ts'), VSBuffer.fromString('hi').buffer, { create: true, overwrite: true, unlock: false, atomic: false });
		const dir2 = await provider.readdir(dirUri);
		assert.deepStrictEqual(dir2, [['a.ts', FileType.File], ['b.ts', FileType.File]]);
		assert.strictEqual(readdirCalls, 2);
	});

	test('readFileStream streams 64KB chunks via remoteReadFileChunk and respects limits & cancellation', async () => {
		const fullBytes = new Uint8Array(150_000);
		for (let i = 0; i < fullBytes.length; i++) {
			fullBytes[i] = i % 251;
		}
		const chunkCalls: Array<{ offset: number; length: number }> = [];
		const backend = upcastPartial<IAdeCloudHostBackendService>({
			remoteReadFileChunk: async (_auth, _path, offset, length): Promise<IAdeRemoteFileChunk> => {
				chunkCalls.push({ offset, length });
				const slice = fullBytes.subarray(offset, Math.min(offset + length, fullBytes.length));
				return {
					data: VSBuffer.wrap(slice),
					eof: offset + slice.byteLength >= fullBytes.length,
				};
			},
		});

		const provider = store.add(new AexusSshFileSystemProvider(backend));
		assert.ok(Boolean(provider.capabilities & FileSystemProviderCapabilities.FileReadStream), 'FileReadStream capability must be advertised');

		const stream = provider.readFileStream(cloudUri('gpu-1', '/var/log/train.log'), {}, CancellationToken.None);
		const collected = await consumeStream(stream, chunks => VSBuffer.concat(chunks.map(c => VSBuffer.wrap(c))).buffer);
		assert.strictEqual(collected.byteLength, fullBytes.byteLength);
		assert.deepStrictEqual(chunkCalls, [
			{ offset: 0, length: 65536 },
			{ offset: 65536, length: 65536 },
			{ offset: 131072, length: 65536 },
		]);

		// Limit exceeded error
		const limitedStream = provider.readFileStream(cloudUri('gpu-1', '/var/log/train.log'), { limits: { size: 100_000 } }, CancellationToken.None);
		let limitErr: IFileSystemProviderError | undefined;
		try {
			await consumeStream(limitedStream, chunks => VSBuffer.concat(chunks.map(c => VSBuffer.wrap(c))).buffer);
		} catch (err) {
			limitErr = err as IFileSystemProviderError;
		}
		assert.strictEqual(limitErr?.code, FileSystemProviderErrorCode.FileTooLarge);

		// Cancellation stops early
		const cts = store.add(new CancellationTokenSource());
		cts.cancel();
		const cancelledCallsBefore = chunkCalls.length;
		const cancelledStream = provider.readFileStream(cloudUri('gpu-1', '/var/log/train.log'), {}, cts.token);
		const cancelledBytes = await consumeStream(cancelledStream, chunks => VSBuffer.concat(chunks.map(c => VSBuffer.wrap(c))).buffer);
		assert.strictEqual(cancelledBytes.byteLength, 0);
		assert.strictEqual(chunkCalls.length, cancelledCallsBefore);
	});

	test('computeWatchSignatureChange and host-grouped watch() heartbeat polling fire ADDED/UPDATED/DELETED events', async () => {
		// Unit test signature diff helper directly
		assert.strictEqual(computeWatchSignatureChange(undefined, '100:10:1', false), undefined, 'initial baseline must not emit');
		assert.strictEqual(computeWatchSignatureChange('100:10:1', '100:10:1', true), undefined, 'identical signature must not emit');
		assert.strictEqual(computeWatchSignatureChange(undefined, '100:10:1', true), FileChangeType.ADDED);
		assert.strictEqual(computeWatchSignatureChange('100:10:1', '200:12:1', true), FileChangeType.UPDATED);
		assert.strictEqual(computeWatchSignatureChange('200:12:1', undefined, true), FileChangeType.DELETED);

		const probeCalls: Array<{ authority: string; filePaths: readonly string[] }> = [];
		const signaturesByHost = new Map<string, Record<string, string | undefined>>([
			['host-a', { '/srv/a.ts': '1000:10:101', '/srv/b.ts': undefined }],
			['host-b', { '/opt/c.ts': '2000:20:201' }],
		]);

		const backend = upcastPartial<IAdeCloudHostBackendService>({
			remoteBatchProbe: async (authority: string, spec: IAdeRemoteBatchProbeSpec): Promise<IAdeRemoteBatchProbeResult> => {
				const paths = spec.filePaths ?? [];
				probeCalls.push({ authority, filePaths: paths });
				const hostSigs = signaturesByHost.get(authority) ?? {};
				const fileSignature: Record<string, string | undefined> = {};
				const fileMtime: Record<string, number | undefined> = {};
				for (const p of paths) {
					fileSignature[p] = hostSigs[p];
				}
				return { pidAlive: {}, fileMtime, fileSignature, gitHead: {}, persistentSessions: {} };
			},
		});

		const provider = store.add(new AexusSshFileSystemProvider(backend, {
			activeWatchPollMs: 60_000,
			idleWatchPollMs: 120_000,
			isFocused: () => true,
		}));

		const events: Array<{ type: FileChangeType; uri: string }> = [];
		store.add(provider.onDidChangeFile(batch => {
			for (const e of batch) {
				events.push({ type: e.type, uri: e.resource.toString() });
			}
		}));

		const w1 = store.add(provider.watch(cloudUri('host-a', '/srv/a.ts'), { recursive: false, excludes: [] }));
		const w2 = store.add(provider.watch(cloudUri('host-a', '/srv/b.ts'), { recursive: false, excludes: [] }));
		const w3 = store.add(provider.watch(cloudUri('host-b', '/opt/c.ts'), { recursive: false, excludes: [] }));

		// First poll establishes baseline — 1 batched call per host, 0 events emitted
		await provider.pollWatchedResourcesNow();
		assert.strictEqual(probeCalls.length, 2, 'must group watched paths by host into 1 remoteBatchProbe per host');
		assert.deepStrictEqual(probeCalls.find(c => c.authority === 'host-a')?.filePaths, ['/srv/a.ts', '/srv/b.ts']);
		assert.deepStrictEqual(events, []);

		// Mutate signatures: a.ts updated, b.ts added, c.ts deleted
		signaturesByHost.set('host-a', { '/srv/a.ts': '1005:14:101', '/srv/b.ts': '1006:5:102' });
		signaturesByHost.set('host-b', { '/opt/c.ts': undefined });

		await provider.pollWatchedResourcesNow();
		const sortedEvents = events.slice().sort((a: { type: FileChangeType; uri: string }, b: { type: FileChangeType; uri: string }) => a.uri.localeCompare(b.uri));
		assert.deepStrictEqual(sortedEvents, [
			{ type: FileChangeType.UPDATED, uri: cloudUri('host-a', '/srv/a.ts').toString() },
			{ type: FileChangeType.ADDED, uri: cloudUri('host-a', '/srv/b.ts').toString() },
			{ type: FileChangeType.DELETED, uri: cloudUri('host-b', '/opt/c.ts').toString() },
		]);

		w1.dispose();
		w2.dispose();
		w3.dispose();
	});

	test('cross-host directory copy routes through remoteCrossHostCopy instead of failing with EISDIR', async () => {
		const crossCalls: Array<{ fromAuth: string; fromPath: string; toAuth: string; toPath: string; overwrite: boolean }> = [];
		const backend = upcastPartial<IAdeCloudHostBackendService>({
			remoteStat: async () => ({ type: 'directory', ctime: 1, mtime: 2, size: 0 }),
			remoteReadFile: async () => { throw new Error('[EISDIR] Is a directory'); },
			remoteCrossHostCopy: async (fromAuth, fromPath, toAuth, toPath, overwrite) => {
				crossCalls.push({ fromAuth, fromPath, toAuth, toPath, overwrite });
			},
		});

		const provider = store.add(new AexusSshFileSystemProvider(backend));
		await provider.copy(cloudUri('host-a', '/srv/dir'), cloudUri('host-b', '/srv/dir-copy'), { overwrite: true });
		assert.deepStrictEqual(crossCalls, [
			{ fromAuth: 'host-a', fromPath: '/srv/dir', toAuth: 'host-b', toPath: '/srv/dir-copy', overwrite: true },
		]);
	});

	test('P1 CloudHostsEditorPane helpers: parseSshCommandString, formatCloudHostTelemetryLine, deriveCloneFolderName', () => {
		assert.deepStrictEqual(
			parseSshCommandString('ssh -p 2222 -i ~/.ssh/id_gpu -J bastion1,bastion2 -o StrictHostKeyChecking=yes ubuntu@gpu.example.com'),
			{
				port: '2222',
				identityFile: '~/.ssh/id_gpu',
				proxyJump: 'bastion1,bastion2',
				strictHostKeyChecking: 'yes',
				user: 'ubuntu',
				hostName: 'gpu.example.com',
				name: 'gpu.example.com',
				alias: 'gpu.example.com',
			},
		);
		assert.deepStrictEqual(
			parseSshCommandString('root@10.0.0.9:2200'),
			{
				user: 'root',
				hostName: '10.0.0.9',
				port: '2200',
				name: '10.0.0.9',
				alias: '10.0.0.9',
			},
		);
		assert.strictEqual(parseSshCommandString('   '), undefined);

		assert.strictEqual(
			formatCloudHostTelemetryLine({ lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 18, cpuUtilPct: 42.4, memUsedPct: 65.2, gpuUtilPct: 91 } }),
			'RTT 18ms · CPU 42% · RAM 65% · GPU 91%',
		);
		assert.strictEqual(
			formatCloudHostTelemetryLine({ lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 24 } }),
			'RTT 24ms',
		);
		assert.strictEqual(formatCloudHostTelemetryLine({ lastTestStatus: undefined }), 'RTT —');

		assert.strictEqual(deriveCloneFolderName('https://github.com/org/my-repo.git'), 'my-repo');
		assert.strictEqual(deriveCloneFolderName('git@github.com:org/aexus-code.git'), 'aexus-code');
	});

	test('Cloud Hosts Studio auth label & instant draft validation', () => {
		assert.strictEqual(formatCloudHostAuthLabel({ identityFile: undefined }), 'SSH Agent');
		assert.strictEqual(formatCloudHostAuthLabel({ identityFile: '   ' }), 'SSH Agent');
		assert.strictEqual(formatCloudHostAuthLabel({ identityFile: '~/.ssh/id_ed25519' }), 'id_ed25519');
		assert.strictEqual(formatCloudHostAuthLabel({ identityFile: 'C:\\Users\\dev\\.ssh\\prod.pem' }), 'prod.pem');

		assert.deepStrictEqual(validateCloudHostDraft({ hostName: '203.0.113.10', port: '2222', alias: 'gpu-1' }), { valid: true, errors: {} });
		const emptyHost = validateCloudHostDraft({ hostName: '   ', port: '22', alias: '' });
		assert.strictEqual(emptyHost.valid, false);
		assert.ok(emptyHost.errors.hostName);

		const badFields = validateCloudHostDraft({ hostName: 'bad host', port: '70000', alias: 'my host' });
		assert.strictEqual(badFields.valid, false);
		assert.ok(badFields.errors.hostName);
		assert.ok(badFields.errors.port);
		assert.ok(badFields.errors.alias);

		const kpis = computeCloudHostKpis([
			{
				id: '1', name: 'GPU-1', alias: 'gpu-1', hostName: '10.0.0.1', port: 22, os: 'linux', source: 'vscode',
				recentDirectories: [], createdAt: 1, updatedAt: 1, lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 83 },
			},
			{
				id: '2', name: 'Win-1', alias: 'win-1', hostName: '10.0.0.2', port: 22, os: 'windows', source: 'ssh-config',
				recentDirectories: [], createdAt: 1, updatedAt: 1, lastTestStatus: { ok: true, checkedAt: 2, latencyMs: 1421 },
			},
			{
				id: '3', name: 'Mac-1', alias: 'mac-1', hostName: '10.0.0.3', port: 22, os: 'macos', source: 'vscode',
				recentDirectories: [], createdAt: 1, updatedAt: 1, lastTestStatus: { ok: false, checkedAt: 3, latencyMs: 500, error: 'timeout' },
			},
			{
				id: '4', name: 'New-1', alias: 'new-1', hostName: '10.0.0.4', port: 22, os: 'linux', source: 'user',
				recentDirectories: [], createdAt: 1, updatedAt: 1,
			},
		]);
		assert.deepStrictEqual(kpis, {
			total: 4,
			connected: 2,
			failing: 1,
			untested: 1,
			avgLatencyMs: 752,
			p95LatencyMs: 1421,
			importedFromVsCode: 2,
			importedFromSshConfig: 1,
		});
	});
});
