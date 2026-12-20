/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { hasKey } from '../../../../../base/common/types.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { ICommandDetectionCapability, ITerminalCommand, TerminalCapability } from '../../../../../platform/terminal/common/capabilities/capabilities.js';
import { IShellLaunchConfig, TerminalSettingId } from '../../../../../platform/terminal/common/terminal.js';
import { IWorkspaceContextService, WorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { AexusGlassSelect } from '../../../../browser/aexusGlassSelect.js';
import { ViewContainerLocation, IViewDescriptorService } from '../../../../common/views.js';
import { IWorkbenchLayoutService, Parts, Position } from '../../../../services/layout/browser/layoutService.js';
import { IPaneCompositePartService } from '../../../../services/panecomposite/browser/panecomposite.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { AdeProjectsService } from '../../../ade/browser/adeProjectsService.js';
import { IAdeProjectsService } from '../../../ade/common/ade.js';
import { IProjectNavigationService, ProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { IProjectTerminalService, ProjectTerminalService } from '../../browser/projectTerminalService.js';
import { ICreateTerminalOptions, ITerminalConfigurationService, ITerminalGroupService, ITerminalInstance, ITerminalInstanceService, ITerminalService } from '../../browser/terminal.js';
import '../../browser/media/terminal.css';
import { TerminalGroup } from '../../browser/terminalGroup.js';
import { TerminalGridLayoutService } from '../../browser/terminalGridLayoutService.js';
import { IXtermWebglPoolClient, XtermWebglContextPool } from '../../browser/xterm/xtermTerminal.js';
import { DEFAULT_COMMANDS_TO_SKIP_SHELL, TerminalCommandId } from '../../common/terminal.js';
import { terminalConfiguration } from '../../common/terminalConfiguration.js';

interface ICockpitFakeInstance extends ITerminalInstance {
	readonly sentTexts: Array<{ text: string; shouldExecute: boolean }>;
	readonly relaunchCount: number;
	readonly fireInputData: (data: string) => void;
	readonly fireLineData: (line: string) => void;
	readonly fireExit: (code: number) => void;
	readonly fireCommandFinished: (cmd: Partial<ITerminalCommand>) => void;
}

function createCockpitFakeInstance(id: number, config: IShellLaunchConfig, store: Pick<DisposableStore, 'add'>): ICockpitFakeInstance {
	const onDisposed = store.add(new Emitter<ITerminalInstance>());
	const onDidFocus = store.add(new Emitter<ITerminalInstance>());
	const onDidInputData = store.add(new Emitter<string>());
	const onTitleChanged = store.add(new Emitter<ITerminalInstance>());
	const onIconChanged = store.add(new Emitter<{ instance: ITerminalInstance; userInitiated: boolean }>());
	const onDidChangeCapabilities = store.add(new Emitter<void>());
	const onLineData = store.add(new Emitter<string>());
	const onExit = store.add(new Emitter<number | undefined>());
	const onCommandExecuted = store.add(new Emitter<ITerminalCommand>());
	const onCommandFinished = store.add(new Emitter<ITerminalCommand>());

	const sentTexts: Array<{ text: string; shouldExecute: boolean }> = [];
	const commands: ITerminalCommand[] = [];
	let disposed = false;
	let relaunchCount = 0;

	const cmdCap: Partial<ICommandDetectionCapability> = {
		commands,
		onCommandExecuted: onCommandExecuted.event,
		onCommandFinished: onCommandFinished.event,
	};

	const inst = new class extends mock<ITerminalInstance>() {
		override readonly instanceId = id;
		override readonly title = config.name ?? `term-${id}`;
		override readonly shellLaunchConfig = config;
		override readonly onDisposed = onDisposed.event;
		override readonly onDidFocus = onDidFocus.event;
		override readonly onDidInputData = onDidInputData.event;
		override readonly onTitleChanged = onTitleChanged.event;
		override readonly onIconChanged = onIconChanged.event;
		override readonly onLineData = onLineData.event;
		override readonly onExit = onExit.event;
		override readonly capabilities = {
			onDidChangeCapabilities: onDidChangeCapabilities.event,
			get: (cap: TerminalCapability) => cap === TerminalCapability.CommandDetection ? cmdCap : undefined,
		} as unknown as ITerminalInstance['capabilities'];
		override readonly statusList = { statuses: [] } as unknown as ITerminalInstance['statusList'];
		override disableLayout = false;
		readonly sentTexts = sentTexts;
		get relaunchCount() { return relaunchCount; }
		override get isDisposed() { return disposed; }
		override attachToElement(): void { }
		override detachFromElement(): void { }
		override layout(): void { }
		override setVisible(): void { }
		override focus(): void { onDidFocus.fire(this); }
		override async focusWhenReady(): Promise<void> { onDidFocus.fire(this); }
		override relaunch(): void { relaunchCount++; }
		override async sendText(text: string, shouldExecute: boolean): Promise<void> {
			sentTexts.push({ text, shouldExecute });
			onDidInputData.fire(text);
		}
		override dispose(): void {
			if (disposed) { return; }
			disposed = true;
			onDisposed.fire(this);
		}
		fireInputData(data: string): void { onDidInputData.fire(data); }
		fireLineData(line: string): void { onLineData.fire(line); }
		fireExit(code: number): void { onExit.fire(code); }
		fireCommandFinished(cmd: Partial<ITerminalCommand>): void {
			const full = {
				command: cmd.command ?? 'npm test',
				exitCode: cmd.exitCode ?? 0,
				duration: cmd.duration ?? 1200,
				getOutput: cmd.getOutput ?? (() => 'ok output'),
			} as ITerminalCommand;
			commands.push(full);
			onCommandFinished.fire(full);
		}
	}();
	return inst as unknown as ICockpitFakeInstance;
}

suite('Terminal Cockpit Overhaul (P0-A / P1-B)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('AexusGlassSelect caches triggerRect on open and avoids forced reflow while typing in search filter', () => {
		const container = document.createElement('div');
		document.body.appendChild(container);
		store.add({ dispose: () => container.remove() });

		const select = store.add(new AexusGlassSelect({
			container,
			items: [
				{ value: 'local', label: 'Local Shell', group: 'Default', osIcon: 'macos' },
				{ value: 'bupt208', label: 'bupt208', description: '10.0.0.1 · /work', badge: '14ms', group: 'Cloud Hosts (SSH)', osIcon: 'ubuntu' },
				{ value: 'gpu-2', label: 'gpu-2', description: '10.0.0.2 · /srv', badge: '28ms', group: 'Cloud Hosts (SSH)', osIcon: 'kali' },
			],
			value: 'local',
			searchable: true,
		}));

		let rectReads = 0;
		const origRect = select.triggerEl.getBoundingClientRect.bind(select.triggerEl);
		select.triggerEl.getBoundingClientRect = () => {
			rectReads++;
			return origRect();
		};

		select.open();
		assert.strictEqual(select.isOpen(), true);
		assert.strictEqual(rectReads, 1, 'open() should read trigger getBoundingClientRect exactly once');

		const searchInput = select.getPortalElement()?.querySelector<HTMLInputElement>('[data-ade-select-search="true"]');
		assert.ok(searchInput);
		searchInput.value = 'bupt';
		searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
		assert.strictEqual(rectReads, 1, 'filtering options must reuse cached triggerRect with zero forced reflow');

		const options = select.getPortalElement()?.querySelectorAll<HTMLButtonElement>('[data-ade-select-option]');
		assert.strictEqual(options?.length, 1);
		options![0].click();
		assert.strictEqual(select.value, 'bupt208');
		assert.strictEqual(select.isOpen(), false);
	});

	test('ProjectTerminalService deduplicates listHosts() IPC with 5s singleflight cache', async () => {
		const services = workbenchInstantiationService(undefined, store);
		const workspace = new Workspace('pt', [new WorkspaceFolder({ uri: URI.file('/projects/Aexus'), name: 'Aexus', index: 0 })]);
		services.stub(IWorkspaceContextService, { getWorkspace: () => workspace, onDidChangeWorkspaceFolders: Event.None });

		const onDidChangeHosts = store.add(new Emitter<void>());
		let listHostsCalls = 0;
		const mockHosts: IAdeCloudHost[] = [
			{ id: 'h1', name: 'BUPT 208', alias: 'bupt208', hostName: '10.0.0.1', user: 'djf', port: 22, os: 'linux', defaultDirectory: '/work', recentDirectories: [], createdAt: 1, updatedAt: 1, source: 'user', lastTestStatus: { ok: true, latencyMs: 12, checkedAt: 1 } },
		];
		services.stub(IAdeCloudHostBackendService, {
			onDidChangeHosts: onDidChangeHosts.event,
			listHosts: async () => {
				listHostsCalls++;
				await new Promise(r => setTimeout(r, 10));
				return mockHosts;
			},
			getEffectiveSshConfigPath: async () => '/tmp/ssh_config',
		});

		const ide = store.add(services.createInstance(ProjectNavigationService));
		services.stub(IProjectNavigationService, ide);
		const ade = store.add(services.createInstance(AdeProjectsService));
		services.stub(IAdeProjectsService, ade);

		const svc = store.add(services.createInstance(ProjectTerminalService));
		// Concurrent listCloudHostTargets calls share the singleflight promise started in constructor
		const [r1, r2] = await Promise.all([svc.listCloudHostTargets(), svc.listCloudHostTargets()]);
		assert.strictEqual(r1.length, 1);
		assert.strictEqual(r2.length, 1);
		assert.strictEqual(listHostsCalls, 1, 'Expected exactly 1 listHosts() IPC call across constructor + concurrent listCloudHostTargets()');

		// Subsequent call within 5s TTL uses cache
		await svc.listCloudHostTargets();
		assert.strictEqual(listHostsCalls, 1);

		// Host change event invalidates cache and refreshes once
		onDidChangeHosts.fire();
		await svc.listCloudHostTargets();
		assert.strictEqual(listHostsCalls, 2);
	});

	test('TerminalGroup supports per-pane broadcast mute, drag-swap cells, OSC 133 pill, port pill, and SSH exit-255 reconnect banner', async () => {
		const services = workbenchInstantiationService(undefined, store);
		let nextId = 1;
		services.stub(ITerminalInstanceService, {
			createInstance: (cfg: IShellLaunchConfig) => createCockpitFakeInstance(nextId++, cfg, store),
		});
		services.stub(ITerminalConfigurationService, {
			config: { enableBell: false } as unknown as ITerminalConfigurationService['config'],
			getFont: () => ({ charWidth: 8, charHeight: 16 } as ReturnType<ITerminalConfigurationService['getFont']>),
		});
		services.stub(IWorkbenchLayoutService, {
			getPanelPosition: () => Position.BOTTOM,
			getSideBarPosition: () => Position.LEFT,
			resizePart: () => { },
		});
		services.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.Panel,
		});
		services.stub(IPaneCompositePartService, {
			getPartId: () => Parts.PANEL_PART,
		});

		const hostEl = document.createElement('div');
		hostEl.classList.add('pane-body', 'integrated-terminal');
		hostEl.style.width = '800px';
		hostEl.style.height = '400px';
		const workbench = document.createElement('div');
		workbench.className = 'monaco-workbench';
		document.body.appendChild(workbench);
		workbench.appendChild(hostEl);
		store.add({ dispose: () => workbench.remove() });
		store.add({ dispose: () => hostEl.remove() });

		const p1 = createCockpitFakeInstance(nextId++, { name: 'local' }, store);
		const group = store.add(services.createInstance(TerminalGroup, hostEl, p1));
		const p2 = group.split({ name: 'bupt208', hostLabel: 'bupt208', isRemotePty: true }, 'right') as ICockpitFakeInstance;
		const p3 = group.split({ name: 'gpu-1', hostLabel: 'gpu-1', isRemotePty: true }, 'down') as ICockpitFakeInstance;
		group.layout(800, 400);

		// 1. Per-pane broadcast mute excludes muted pane from both live broadcastInput and broadcastText
		group.setActiveInstanceByIndex(0);
		group.broadcastInput = true;
		assert.strictEqual(group.togglePaneBroadcastMute(p2), true);
		assert.strictEqual(group.isPaneBroadcastMuted(p2), true);

		p1.fireInputData('ls\r');
		await Promise.resolve();
		assert.strictEqual(p2.sentTexts.length, 0, 'Muted pane must not receive broadcastInput');
		assert.strictEqual(p3.sentTexts.length, 1, 'Unmuted pane must receive broadcastInput');

		await group.broadcastText('echo hi', true);
		assert.strictEqual(p2.sentTexts.length, 0, 'Muted pane must not receive broadcastText');
		assert.strictEqual(p1.sentTexts.length, 1);
		assert.strictEqual(p3.sentTexts.length, 2);

		// 2. Swap panes preserves instances without disposing
		assert.strictEqual(group.swapPanes(p1.instanceId, p3), true);
		assert.strictEqual(group.terminalInstances[0], p3);
		assert.strictEqual(group.terminalInstances[2], p1);
		assert.ok(group.terminalInstances.every(inst => !inst.isDisposed));

		// 3. OSC 133 command status/duration pill
		p1.fireCommandFinished({ command: 'pnpm test', exitCode: 0, duration: 1200 });
		const okPills = hostEl.querySelectorAll<HTMLElement>('.terminal-grid-pane-cmd-pill.is-ok');
		assert.strictEqual(okPills.length, 1);
		assert.strictEqual(okPills[0].textContent, '✓ 1.2s');

		p1.fireCommandFinished({ command: 'false', exitCode: 2, duration: 50 });
		const errPills = hostEl.querySelectorAll<HTMLElement>('.terminal-grid-pane-cmd-pill.is-err');
		assert.strictEqual(errPills.length, 1);
		assert.strictEqual(errPills[0].textContent, '✗ Exit 2');

		// 4. Listening port preview pill
		p2.fireLineData('Server listening on http://127.0.0.1:5173/');
		const portPills = Array.from(hostEl.querySelectorAll<HTMLButtonElement>('.terminal-grid-pane-port-pill')).filter(b => !b.hidden);
		assert.strictEqual(portPills.length, 1);
		assert.strictEqual(portPills[0].textContent, ':5173');

		// 5. Inline SSH exit-255 reconnect banner + Enter reconnect
		p2.fireExit(255);
		const visibleBanners = Array.from(hostEl.querySelectorAll<HTMLElement>('.terminal-ssh-reconnect-banner')).filter(b => !b.hidden);
		assert.strictEqual(visibleBanners.length, 1);
		const paneEl = visibleBanners[0].closest('.terminal-split-pane') as HTMLElement;
		const body = paneEl.querySelector<HTMLElement>('.terminal-grid-pane-body')!;
		for (const width of [800, 560, 1080]) {
			hostEl.style.width = width + 'px';
			group.layout(width, 400);
			const banner = visibleBanners[0].getBoundingClientRect();
			assert.ok(banner.height > 0 && body.clientHeight > 0);
			assert.ok(body.getBoundingClientRect().bottom <= banner.top, 'reconnect row must not cover the last terminal line');
			assert.ok(visibleBanners[0].scrollWidth <= visibleBanners[0].clientWidth + 1);
		}
		const disconnectedHeight = body.clientHeight;
		paneEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		assert.strictEqual(p2.relaunchCount, 1);
		assert.strictEqual(visibleBanners[0].hidden, true);
		assert.ok(body.clientHeight > disconnectedHeight);
	});

	test('TerminalGridLayoutService parallelizes applyGridLayout while preserving row-major cell order', async () => {
		const services = workbenchInstantiationService(undefined, store);
		const workspace = new Workspace('grid-par', [new WorkspaceFolder({ uri: URI.file('/projects/Aexus'), name: 'Aexus', index: 0 })]);
		services.stub(IWorkspaceContextService, { getWorkspace: () => workspace, onDidChangeWorkspaceFolders: Event.None });
		services.stub(IAdeCloudHostBackendService, {
			onDidChangeHosts: Event.None,
			listHosts: async () => [],
			getEffectiveSshConfigPath: async () => '/tmp/ssh_config',
		});
		const ide = store.add(services.createInstance(ProjectNavigationService));
		services.stub(IProjectNavigationService, ide);
		const ade = store.add(services.createInstance(AdeProjectsService));
		services.stub(IAdeProjectsService, ade);
		const pt = store.add(services.createInstance(ProjectTerminalService));
		services.stub(IProjectTerminalService, pt);

		let nextId = 1;
		let activeGroup: TerminalGroup | undefined;
		const groups: TerminalGroup[] = [];
		const hostEl = document.createElement('div');
		hostEl.style.width = '800px';
		hostEl.style.height = '400px';
		document.body.appendChild(hostEl);
		store.add({ dispose: () => hostEl.remove() });

		services.stub(ITerminalInstanceService, {
			createInstance: (cfg: IShellLaunchConfig) => createCockpitFakeInstance(nextId++, cfg, store),
		});
		services.stub(ITerminalConfigurationService, {
			config: { enableBell: false } as unknown as ITerminalConfigurationService['config'],
			getFont: () => ({ charWidth: 8, charHeight: 16 } as ReturnType<ITerminalConfigurationService['getFont']>),
		});
		services.stub(IWorkbenchLayoutService, {
			getPanelPosition: () => Position.BOTTOM,
			getSideBarPosition: () => Position.LEFT,
			resizePart: () => { },
		});
		services.stub(IViewDescriptorService, { getViewLocationById: () => ViewContainerLocation.Panel });
		services.stub(IPaneCompositePartService, { getPartId: () => Parts.PANEL_PART });
		services.stub(ITerminalGroupService, {
			get activeGroup() { return activeGroup; },
			set activeGroup(g: TerminalGroup | undefined) { activeGroup = g; },
			get groups() { return groups; },
			getGroupForInstance: (inst: ITerminalInstance) => groups.find(g => g.terminalInstances.includes(inst)),
			showPanel: async () => { },
		});

		let inFlight = 0;
		let maxConcurrent = 0;
		services.stub(ITerminalService, {
			createTerminal: async (opts?: ICreateTerminalOptions) => {
				inFlight++;
				maxConcurrent = Math.max(maxConcurrent, inFlight);
				await new Promise(r => setTimeout(r, 15));
				inFlight--;
				const cfg = (opts?.config ?? {}) as IShellLaunchConfig;
				if (opts?.location && typeof opts.location === 'object' && hasKey(opts.location as Record<string, unknown>, { parentTerminal: true })) {
					const parent = await (opts.location as { parentTerminal: ITerminalInstance }).parentTerminal;
					const g = groups.find(cand => cand.terminalInstances.includes(parent))!;
					return g.split(cfg, 'right');
				}
				const inst = createCockpitFakeInstance(nextId++, cfg, store);
				const g = store.add(services.createInstance(TerminalGroup, hostEl, inst));
				g.layout(800, 400);
				groups.push(g);
				activeGroup = g;
				return inst;
			},
			setActiveInstance: () => { },
		});

		const gridService = store.add(services.createInstance(TerminalGridLayoutService));
		const group = await gridService.applyGridLayout({
			rows: 2,
			cols: 2,
			openInNewGroup: true,
			cells: [
				{ label: 'cell-0' },
				{ label: 'cell-1' },
				{ label: 'cell-2' },
				{ label: 'cell-3' },
			],
		});
		assert.ok(group);
		assert.ok(maxConcurrent >= 2, `Expected parallel terminal creation, got maxConcurrent=${maxConcurrent}`);
		assert.deepStrictEqual(
			group.terminalInstances.map(i => i.shellLaunchConfig.name),
			['cell-0 · Local', 'cell-1 · Local', 'cell-2 · Local', 'cell-3 · Local'],
		);
	});

	test('XtermWebglContextPool enforces per-window LRU cap and protects Sixel/iTerm2 inline images', () => {
		const pool = new XtermWebglContextPool(2, 30_000);
		const fakeWin = {} as Window;
		const makeClient = (visible: boolean, hasImages = false) => {
			let released = 0;
			const client: IXtermWebglPoolClient & { released: number; setVis: (v: boolean) => void; setImg: (v: boolean) => void } = {
				isVisible: visible,
				hasRenderedInlineImages: hasImages,
				get released() { return released; },
				releaseWebglForPool() { released++; },
				setVis(v: boolean) { (this as { isVisible: boolean }).isVisible = v; },
				setImg(v: boolean) { (this as { hasRenderedInlineImages: boolean }).hasRenderedInlineImages = v; },
			};
			return client;
		};

		const c1 = makeClient(true, false);
		const c2 = makeClient(true, true); // Sixel/iTerm2 protected
		const c3 = makeClient(true, false);

		pool.acquire(fakeWin, c1, 1000);
		pool.acquire(fakeWin, c2, 2000);
		assert.strictEqual(pool.getActiveCount(fakeWin), 2);

		// Acquiring c3 must evict c1 (LRU without images) and keep c2
		pool.acquire(fakeWin, c3, 3000);
		assert.strictEqual(c1.released, 1);
		assert.strictEqual(c2.released, 0);
		assert.strictEqual(pool.getActiveCount(fakeWin), 2);

		// Mark both c2 (with images) and c3 (no images) hidden; only c3 is reclaimed after >30s
		c2.setVis(false);
		c3.setVis(false);
		pool.markVisible(fakeWin, c2, false, 4000);
		pool.markVisible(fakeWin, c3, false, 4000);

		assert.strictEqual(pool.reclaimHidden(fakeWin, 20_000), 0, 'Must not reclaim before 30s');
		assert.strictEqual(pool.reclaimHidden(fakeWin, 35_000), 1, 'Must reclaim hidden non-image client after >30s');
		assert.strictEqual(c3.released, 1);
		assert.strictEqual(c2.released, 0, 'Must NEVER reclaim client with rendered inline images');

		pool.release(fakeWin, c2);
		assert.strictEqual(pool.getActiveCount(fakeWin), 0);
	});

	test('terminal skip-shell and default configuration values match P0-B / P1-B specs', () => {
		assert.ok(DEFAULT_COMMANDS_TO_SKIP_SHELL.includes(TerminalCommandId.TogglePaneBroadcastMute));
		assert.ok(DEFAULT_COMMANDS_TO_SKIP_SHELL.includes('aexus.toggleWorkbenchMode'));
		assert.ok(DEFAULT_COMMANDS_TO_SKIP_SHELL.includes('aexus.omniJump'));
		assert.ok(DEFAULT_COMMANDS_TO_SKIP_SHELL.includes('aexus.nextPendingSession'));
		assert.ok(DEFAULT_COMMANDS_TO_SKIP_SHELL.includes('workbench.action.browser.openOrList'));

		assert.strictEqual(terminalConfiguration[TerminalSettingId.Scrollback].default, 10000);
		assert.strictEqual(terminalConfiguration[TerminalSettingId.SmoothScrolling].default, true);
		assert.strictEqual(terminalConfiguration[TerminalSettingId.TabsFocusMode].default, 'singleClick');
		const schemes = terminalConfiguration[TerminalSettingId.AllowedLinkSchemes].default as string[];
		assert.ok(schemes.includes('aexus-ssh'));
		assert.ok(schemes.includes('ade-project'));
	});

	test('TerminalGridLayoutService adopts live existing:<instanceId> terminals without respawn, clones duplicates, and supports 5x5 free-form grids', async () => {
		const services = workbenchInstantiationService(undefined, store);
		const workspace = new Workspace('grid-live', [new WorkspaceFolder({ uri: URI.file('/projects/Aexus'), name: 'Aexus', index: 0 })]);
		services.stub(IWorkspaceContextService, { getWorkspace: () => workspace, onDidChangeWorkspaceFolders: Event.None });
		const mockHosts: IAdeCloudHost[] = [
			{ id: 'h1', name: 'BUPT 208', alias: 'bupt208', hostName: '10.0.0.1', user: 'djf', port: 22, os: 'linux', defaultDirectory: '/work', recentDirectories: [], createdAt: 1, updatedAt: 1, source: 'user' },
		];
		services.stub(IAdeCloudHostBackendService, {
			onDidChangeHosts: Event.None,
			listHosts: async () => mockHosts,
			getEffectiveSshConfigPath: async () => '/tmp/ssh_config',
		});

		const ide = store.add(services.createInstance(ProjectNavigationService));
		services.stub(IProjectNavigationService, ide);
		const ade = store.add(services.createInstance(AdeProjectsService));
		services.stub(IAdeProjectsService, ade);
		const pt = store.add(services.createInstance(ProjectTerminalService));
		services.stub(IProjectTerminalService, pt);

		let nextId = 1;
		let activeGroup: TerminalGroup | undefined;
		const groups: TerminalGroup[] = [];
		const allInstances: ICockpitFakeInstance[] = [];
		const hostEl = document.createElement('div');
		hostEl.style.width = '1200px';
		hostEl.style.height = '800px';
		document.body.appendChild(hostEl);
		store.add({ dispose: () => hostEl.remove() });

		services.stub(ITerminalInstanceService, {
			createInstance: (cfg: IShellLaunchConfig) => {
				const inst = createCockpitFakeInstance(nextId++, cfg, store);
				allInstances.push(inst);
				return inst;
			},
		});
		services.stub(ITerminalConfigurationService, {
			config: { enableBell: false } as unknown as ITerminalConfigurationService['config'],
			getFont: () => ({ charWidth: 8, charHeight: 16 } as ReturnType<ITerminalConfigurationService['getFont']>),
		});
		services.stub(IWorkbenchLayoutService, {
			getPanelPosition: () => Position.BOTTOM,
			getSideBarPosition: () => Position.LEFT,
			resizePart: () => { },
		});
		services.stub(IViewDescriptorService, { getViewLocationById: () => ViewContainerLocation.Panel });
		services.stub(IPaneCompositePartService, { getPartId: () => Parts.PANEL_PART });

		const createGroup = (instOrCfg?: ITerminalInstance | IShellLaunchConfig) => {
			const g = store.add(services.createInstance(TerminalGroup, hostEl, instOrCfg));
			g.layout(1200, 800);
			groups.push(g);
			return g;
		};
		services.stub(ITerminalGroupService, {
			get activeGroup() { return activeGroup; },
			set activeGroup(g: TerminalGroup | undefined) { activeGroup = g; },
			get groups() { return groups; },
			createGroup,
			getGroupForInstance: (inst: ITerminalInstance) => groups.find(g => g.terminalInstances.includes(inst)),
			unsplitInstance: (inst: ITerminalInstance) => {
				const oldGroup = groups.find(g => g.terminalInstances.includes(inst));
				if (oldGroup && oldGroup.terminalInstances.length >= 2) {
					oldGroup.removeInstance(inst);
					createGroup(inst);
				}
			},
			showPanel: async () => { },
		});
		services.stub(ITerminalService, {
			get instances() { return allInstances.filter(i => !i.isDisposed); },
			createTerminal: async (opts?: ICreateTerminalOptions) => {
				const cfg = (opts?.config ?? {}) as IShellLaunchConfig;
				if (opts?.location && typeof opts.location === 'object' && hasKey(opts.location as Record<string, unknown>, { parentTerminal: true })) {
					const parent = await (opts.location as { parentTerminal: ITerminalInstance }).parentTerminal;
					const g = groups.find(cand => cand.terminalInstances.includes(parent))!;
					return g.split(cfg, 'right');
				}
				const inst = createCockpitFakeInstance(nextId++, cfg, store);
				allInstances.push(inst);
				const g = createGroup(inst);
				activeGroup = g;
				return inst;
			},
			setActiveInstance: () => { },
		});

		// Pre-open two live terminals in separate groups
		const liveA = createCockpitFakeInstance(nextId++, { name: 'Live-A', cwd: '/projects/Aexus' }, store);
		allInstances.push(liveA);
		const groupA = createGroup(liveA);
		const liveB = createCockpitFakeInstance(nextId++, { name: 'Live-B', hostLabel: 'bupt208', isRemotePty: true }, store);
		allInstances.push(liveB);
		createGroup(liveB);
		activeGroup = groupA;

		const gridService = store.add(services.createInstance(TerminalGridLayoutService));

		// getAvailableTargets() must list Open Terminals (Live) at the top
		const targets = await gridService.getAvailableTargets();
		const existingTargets = targets.filter(t => t.category === 'existing');
		assert.strictEqual(existingTargets.length, 2);
		assert.strictEqual(existingTargets[0].id, `existing:${liveA.instanceId}`);
		assert.strictEqual(existingTargets[1].id, `existing:${liveB.instanceId}`);

		// Apply 2x2 grid adopting liveB in cell 0, liveA in cell 1, duplicate liveB in cell 2 (must clone), and cloud host in cell 3
		const adoptedGroup = await gridService.applyGridLayout({
			rows: 2,
			cols: 2,
			openInNewGroup: false,
			cells: [
				{ targetUri: `existing:${liveB.instanceId}` },
				{ targetUri: `existing:${liveA.instanceId}` },
				{ targetUri: `existing:${liveB.instanceId}` },
				{ targetUri: 'aexus-ssh://bupt208/work', label: 'bupt208' },
			],
		});
		assert.ok(adoptedGroup);
		assert.deepStrictEqual(adoptedGroup.gridDimensions, { rows: 2, cols: 2 });
		assert.strictEqual(adoptedGroup.terminalInstances.length, 4);
		assert.strictEqual(adoptedGroup.terminalInstances[0], liveB, 'Cell 0 must adopt exact liveB without respawn');
		assert.strictEqual(adoptedGroup.terminalInstances[1], liveA, 'Cell 1 must adopt exact liveA without respawn');
		assert.notStrictEqual(adoptedGroup.terminalInstances[2], liveB, 'Duplicate cell 2 must spawn a clone instead of duplicating instance');
		assert.strictEqual(adoptedGroup.terminalInstances[2].shellLaunchConfig.hostLabel, 'bupt208');
		assert.strictEqual(adoptedGroup.terminalInstances[3].shellLaunchConfig.hostLabel, 'bupt208');
		assert.strictEqual(liveA.isDisposed, false);
		assert.strictEqual(liveB.isDisposed, false);

		// Verify free-form 5x5 grid (25 panes) works end-to-end with zero artificial 16-cell cap
		const bigGroup = await gridService.applyGridLayout({
			rows: 5,
			cols: 5,
			openInNewGroup: true,
		});
		assert.ok(bigGroup);
		assert.strictEqual(bigGroup.terminalInstances.length, 25);
		assert.deepStrictEqual(bigGroup.gridDimensions, { rows: 5, cols: 5 });

		// Verify saving & loading a 5x5 preset preserves all 25 cells
		const saved5x5 = await gridService.saveLayout({
			name: '5x5 Matrix',
			rows: 5,
			cols: 5,
			cells: [{ targetUri: 'aexus-ssh://bupt208/work', label: 'bupt208' }],
		});
		assert.strictEqual(saved5x5.rows, 5);
		assert.strictEqual(saved5x5.cols, 5);
		assert.strictEqual(saved5x5.cells.length, 25);
	});
});
