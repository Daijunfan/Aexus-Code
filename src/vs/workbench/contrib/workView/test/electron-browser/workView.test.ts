/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { getZoomFactor, getZoomLevel, setZoomFactor, setZoomLevel } from '../../../../../base/browser/browser.js';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { KeyCode } from '../../../../../base/common/keyCodes.js';
import { KeyCodeChord } from '../../../../../base/common/keybindings.js';
import { isMacintosh, OperatingSystem } from '../../../../../base/common/platform.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { MenuItemAction, MenuRegistry, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { IAexusBotDownloadEvent, IAexusBotStatus, IAexusBotWorkViewSync } from '../../../../../platform/aexusBot/common/aexusBot.js';
import { PermissionCategory } from '../../../../../platform/browserView/common/browserPermissions.js';
import { BrowserViewStorageScope, IBrowserViewPermissionRequestEvent, IBrowserViewBounds, IBrowserViewKeyDownEvent, IBrowserViewLoadingEvent, IBrowserViewNavigationEvent } from '../../../../../platform/browserView/common/browserView.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IMainProcessService } from '../../../../../platform/ipc/common/mainProcessService.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { KeybindingResolver, ResultKind } from '../../../../../platform/keybinding/common/keybindingResolver.js';
import { KeybindingsRegistry } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { ResolvedKeybindingItem } from '../../../../../platform/keybinding/common/resolvedKeybindingItem.js';
import { IMenubarData } from '../../../../../platform/menubar/common/menubar.js';
import { INotificationService, NoOpNotification, Severity } from '../../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { ColorScheme } from '../../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { TestColorTheme, TestThemeService } from '../../../../../platform/theme/test/common/testThemeService.js';
import { AEXUS_DEFAULT_DARK_THEME, AEXUS_DEFAULT_LIGHT_THEME } from '../../../../browser/parts/titlebar/aexusThemeToggle.js';
import { createWorkspaceViewSwitch } from '../../../../browser/parts/titlebar/titlebarPart.js';
import { ZoomResetAction } from '../../../../electron-browser/actions/windowActions.js';
import { NativeMenubarControl } from '../../../../electron-browser/parts/titlebar/menubarControl.js';
import { MacLinuxKeyboardMapper } from '../../../../services/keybinding/common/macLinuxKeyboardMapper.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { AexusWorkViewContext, IWorkViewService, workViewGlobalCommands } from '../../../../services/workView/common/workView.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestLifecycleService } from '../../../../test/common/workbenchTestServices.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../../browserView/common/browserView.js';
import { ShowAllCommandsAction } from '../../../quickaccess/browser/commandsQuickAccess.js';
import { WorkViewService } from '../../electron-browser/workView.contribution.js';

suite('Aexus Work view', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function setup(creationGate?: Promise<void>) {
		const instantiation = workbenchInstantiationService(undefined, store);
		const root = append(mainWindow.document.body, $('.monaco-workbench'));
		root.style.cssText = 'position:fixed; inset:0; width:540px; height:400px';
		store.add({ dispose: () => root.remove() });
		const title = append(root, $('.part.titlebar'));
		title.style.height = '37px';
		instantiation.stub(IWorkbenchLayoutService, {
			mainContainer: root, getContainer: () => title, isVisible: () => true, focusPart: () => { },
			onDidLayoutMainContainer: Event.None, onDidChangePartVisibility: Event.None,
		});
		const calls: string[] = [];
		const channels: string[] = [];
		const states: IAexusBotWorkViewSync[] = [];
		const bounds: IBrowserViewBounds[] = [];
		const status = store.add(new Emitter<IAexusBotStatus>());
		const downloads = store.add(new Emitter<IAexusBotDownloadEvent>());
		const themeRequests = store.add(new Emitter<'light' | 'dark'>());
		const permissions = store.add(new Emitter<IBrowserViewPermissionRequestEvent>());
		const external = store.add(new Emitter<string>());
		const keys = store.add(new Emitter<IBrowserViewKeyDownEvent>());
		const navigation = store.add(new Emitter<IBrowserViewNavigationEvent>());
		const loading = store.add(new Emitter<IBrowserViewLoadingEvent>());
		let visible = false;
		const model = upcastPartial<IBrowserViewModel>({
			id: 'work-1', url: 'about:blank',
			get visible() { return visible; },
			onWillDispose: Event.None, onDidChangeVisibility: Event.None, onDidKeyCommand: keys.event,
			onDidNavigate: navigation.event, onDidChangeLoadingState: loading.event,
			onDidRequestOpenExternal: external.event, onDidRequestPermission: permissions.event,
			setPermissions: async (origin, grants) => { calls.push(origin + ':' + grants[0].state); },
			setVisible: async value => { visible = value; },
			loadURL: async url => { calls.push(url); },
			layout: async rect => { bounds.push(rect); },
			focus: async () => { },
			captureScreenshot: () => new Promise(() => { }),
			dispose: () => calls.push('dispose'),
		});
		instantiation.stub(IBrowserViewWorkbenchService, {
			createExternalBrowserView: async (url, source, owner, options) => {
				assert.deepStrictEqual([source, owner, options], [undefined, undefined, { session: { scope: BrowserViewStorageScope.Ephemeral }, backgroundThrottling: false }]);
				calls.push(url);
				await creationGate;
				return model;
			},
		});
		const ready = { state: 'ready', url: 'http://127.0.0.1:1234/' };
		let locked = false;
		instantiation.stub(IMainProcessService, {
			getChannel: channel => {
				assert.strictEqual(channel, 'aexusBot');
				channels.push(channel);
				return {
					listen: <T>(event: string) => {
						if (event === 'onDidRequestTheme') { return themeRequests.event as Event<T>; }
						return (event === 'onDidDownload' ? downloads.event : status.event) as Event<T>;
					},
					call: async <T>(command: string, args: unknown[]) => {
						if (command === 'syncWorkView') {
							states.push(args[1] as IAexusBotWorkViewSync);
							return undefined as T;
						}
						calls.push([command, ...args].filter(Boolean).join(':'));
						return (locked ? { state: 'lock-conflict' } : ready) as T;
					},
				};
			},
		});
		const service = store.add(instantiation.createInstance(WorkViewService));
		instantiation.set(IWorkViewService, service);
		const run = (command: string) => instantiation.invokeFunction(CommandsRegistry.getCommand('workbench.action.aexus.' + command)!.handler);
		return { service, instantiation, channels, calls, states, bounds, model, run, root, title, keys, navigation, loading, permissions, external, status, downloads, themeRequests, lock: (value: boolean) => locked = value };
	}

	test('Build defers Work IPC until profile restore and reuses the authenticated view across switches', async () => {
		const { service, instantiation, channels, calls, model, states, bounds, run, navigation, loading } = setup();
		const storage = instantiation.get(IStorageService);
		const context = instantiation.get(IContextKeyService);
		assert.strictEqual(service.activeView, 'build');
		assert.deepStrictEqual(channels, []);
		assert.deepStrictEqual(calls, []);
		storage.store('aexus.workView.active', 'work', StorageScope.PROFILE, StorageTarget.USER);
		service.restore();
		await timeout(0);
		assert.deepStrictEqual(calls, ['ensureStarted', 'about:blank', 'authenticateWorkView:work-1', 'http://127.0.0.1:1234/?embed=1&theme=dark']);
		assert.strictEqual(AexusWorkViewContext.getValue(context), true);
		assert.deepStrictEqual(bounds.at(-1), { windowId: mainWindow.vscodeWindowId, x: 0, y: 37, width: 540, height: 363, zoomFactor: getZoomFactor(mainWindow), cornerRadius: 0 });
		assert.strictEqual(model.visible, true);
		const count = states.length;
		navigation.fire(upcastPartial<IBrowserViewNavigationEvent>({ url: model.url }));
		loading.fire({ loading: false });
		assert.strictEqual(states.length, count + 2);
		run('switchToBuild');
		assert.strictEqual(model.visible, false);
		assert.strictEqual(states.at(-1)?.visible, false);
		assert.strictEqual(storage.get('aexus.workView.active', StorageScope.PROFILE), 'build');
		assert.ok(storage.keys(StorageScope.PROFILE, StorageTarget.USER).includes('aexus.workView.active'));
		assert.strictEqual(AexusWorkViewContext.getValue(context), false);
		(instantiation.get(IThemeService) as TestThemeService).setTheme(new TestColorTheme({}, ColorScheme.LIGHT));
		run('toggleBuildWork');
		run('switchToWork');
		assert.deepStrictEqual(states.at(-1), { theme: 'light', visible: true, zoomFactor: getZoomFactor(mainWindow) });
		service.dispose();
		assert.deepStrictEqual(channels, ['aexusBot']);
		assert.deepStrictEqual(calls.slice(4), ['dispose']);
	});

	test('active Work stays visible when the host document is hidden', async () => {
		const { service, model, states, loading } = setup();
		service.setActiveView('work');
		await timeout(0);
		const hidden = sinon.stub(mainWindow.document, 'hidden').get(() => true);
		try {
			const count = states.length;
			mainWindow.document.dispatchEvent(new mainWindow.Event('visibilitychange'));
			assert.strictEqual(states.length, count);
			loading.fire({ loading: false });
			assert.strictEqual(states.at(-1)?.visible, true);
			service.setActiveView('build');
			assert.strictEqual(states.at(-1)?.visible, false);
			service.setActiveView('work');
			assert.strictEqual(model.visible, true);
			assert.strictEqual(states.at(-1)?.visible, true);
		} finally {
			hidden.restore();
		}
	});

	test('Work theme requests update the workbench only when the color scheme changes', async () => {
		const { service, instantiation, themeRequests, states } = setup();
		const update = instantiation.spy(IConfigurationService, 'updateValue');
		service.setActiveView('work');
		await timeout(0);
		themeRequests.fire('dark');
		assert.strictEqual(update.callCount, 0);
		themeRequests.fire('light');
		assert.deepStrictEqual(update.args, [['workbench.colorTheme', AEXUS_DEFAULT_LIGHT_THEME]]);
		(instantiation.get(IThemeService) as TestThemeService).setTheme(new TestColorTheme({}, ColorScheme.LIGHT));
		assert.strictEqual(states.at(-1)?.theme, 'light');
		themeRequests.fire('dark');
		assert.deepStrictEqual(update.secondCall.args, ['workbench.colorTheme', AEXUS_DEFAULT_DARK_THEME]);
	});

	test('narrow titlebar keeps both tabs and project navigation space, including on lock conflict and retry', async () => {
		const { service, root, title, lock, model } = setup();
		const bar = append(title, $('.titlebar-container.has-center'));
		bar.style.cssText = 'width:270px; --editor-start:120px';
		const navigation = append(append(bar, $('.titlebar-left')), $('.project-navigation-toolbar'));
		const center = append(bar, $('.titlebar-center'));
		store.add(createWorkspaceViewSwitch(center, service));
		const [build, work] = center.querySelectorAll<HTMLButtonElement>('[role=tab]');
		assert.strictEqual(center.querySelector('[role=tablist]')?.getAttribute('aria-label'), 'Workspace View');
		assert.strictEqual(build.getAttribute('aria-selected'), 'true');
		assert.ok(work.offsetWidth > 0);
		const left = work.getBoundingClientRect().left;
		lock(true);
		work.click();
		await timeout(0);
		assert.strictEqual(work.getAttribute('aria-selected'), 'true');
		assert.strictEqual(mainWindow.getComputedStyle(navigation).visibility, 'hidden');
		assert.strictEqual(work.getBoundingClientRect().left, left);
		assert.ok(root.querySelector('[role=status]')?.textContent?.includes('already running'));
		lock(false);
		root.querySelector<HTMLButtonElement>('.aexus-work-status button')!.click();
		await timeout(0);
		assert.strictEqual(model.visible, true);
		build.click();
		assert.strictEqual(service.activeView, 'build');
		assert.strictEqual(mainWindow.getComputedStyle(navigation).visibility, 'visible');
	});

	test('switcher stays anchored and clear of title actions at desktop and narrow widths', () => {
		const { service, root, title } = setup();
		root.classList.add('mac');
		const bar = append(title, $('.titlebar-container.has-center'));
		bar.style.cssText = '--editor-start:304px; --project-width:300px';
		const left = append(bar, $('.titlebar-left'));
		const navigation = append(left, $('.project-navigation-toolbar'));
		append(append(navigation, $('.actions-container')), $('.aexus-nav-project'));
		const center = append(bar, $('.titlebar-center'));
		store.add(createWorkspaceViewSwitch(center, service));
		const tabs = center.querySelector<HTMLElement>('.aexus-view-mode-switch')!;
		const command = append(append(center, $('.window-title')), $('.command-center'));
		command.textContent = 'Go Back · Search · Go Forward';
		const actions = append(append(bar, $('.titlebar-right')), $('.action-toolbar-container'));
		for (const width of [1440, 500, 360]) {
			root.style.width = width + 'px';
			let anchor: number | undefined;
			for (const view of ['build', 'work', 'build'] as const) {
				service.setActiveView(view);
				actions.style.width = view === 'work' ? '0px' : '112px';
				const rect = tabs.getBoundingClientRect();
				anchor ??= rect.left;
				assert.strictEqual(rect.left, anchor);
				assert.ok(rect.left >= 74 && rect.right <= actions.getBoundingClientRect().left);
				for (const button of tabs.querySelectorAll('button')) {
					const bounds = button.getBoundingClientRect();
					assert.strictEqual(mainWindow.document.elementFromPoint(bounds.left + 10, bounds.top + 10), button);
				}
				assert.ok(actions.getBoundingClientRect().right <= width);
				assert.strictEqual(command.offsetWidth > 0, width === 1440);
				assert.strictEqual(mainWindow.getComputedStyle(command).visibility, view === 'work' ? 'hidden' : 'visible');
				if (width === 1440) {
					assert.strictEqual(rect.left, 310);
				}
			}
		}
	});

	test('coalesces rapid retries and ignores a late load after an unexpected stop', async () => {
		const creation = new DeferredPromise<void>();
		const load = new DeferredPromise<void>();
		const { service, calls, model, root, status, lock } = setup(creation.p);
		model.loadURL = async () => { calls.push('load'); await load.p; };
		lock(true);
		service.setActiveView('work');
		await timeout(0);
		const retry = root.querySelector<HTMLButtonElement>('.aexus-work-status button')!;
		lock(false);
		retry.click();
		assert.ok(retry.disabled);
		// Dispatch directly to exercise the host guard even when the button is disabled.
		retry.dispatchEvent(new MouseEvent('click'));
		await timeout(0);
		assert.deepStrictEqual(calls, ['ensureStarted', 'ensureStarted', 'about:blank']);
		await creation.complete();
		await timeout(0);
		status.fire({ state: 'stopped' });
		retry.dispatchEvent(new MouseEvent('click'));
		await load.complete();
		await timeout(0);
		assert.deepStrictEqual(calls.slice(3), ['authenticateWorkView:work-1', 'load']);
		assert.strictEqual(model.visible, false);
		assert.strictEqual(root.querySelector('[role=status]')?.textContent, 'Work is unavailable.');
		assert.ok(!retry.disabled && !retry.hidden);
		retry.click();
		await timeout(0);
		assert.strictEqual(model.visible, true);
		assert.deepStrictEqual(calls.slice(5), ['ensureStarted', 'authenticateWorkView:work-1', 'load']);
	});

	test('disposes a late BrowserView when the daemon fails during creation', async () => {
		const creation = new DeferredPromise<void>();
		const { service, calls, status, root } = setup(creation.p);
		service.setActiveView('work');
		await timeout(0);
		status.fire({ state: 'error', error: 'Daemon exited' });
		await creation.complete();
		await timeout(0);
		assert.deepStrictEqual(calls, ['ensureStarted', 'about:blank', 'dispose']);
		assert.strictEqual(root.querySelector('[role=status]')?.textContent, 'Daemon exited');
	});

	test('does not flash a failure on shutdown or after disposal', async () => {
		const { service, instantiation, status, root } = setup();
		service.setActiveView('work');
		await timeout(0);
		const overlay = root.querySelector<HTMLElement>('.aexus-work-status')!;
		assert.ok(overlay.hidden);
		(instantiation.get(ILifecycleService) as TestLifecycleService).willShutdown = true;
		status.fire({ state: 'stopped' });
		assert.ok(overlay.hidden);
		service.dispose();
		status.fire({ state: 'stopped' });
		assert.ok(overlay.hidden);
	});

	test('download errors are only visible while Work is active', async () => {
		const { service, instantiation, downloads, model } = setup();
		const messages: string[] = [];
		instantiation.stub(INotificationService, {
			notify: notification => {
				assert.strictEqual(notification.severity, Severity.Error);
				messages.push(String(notification.message));
				return new class extends NoOpNotification {
					override close() { messages.push('closed'); }
				}();
			},
		});
		service.setActiveView('work');
		await timeout(0);
		downloads.fire({ filename: 'report.pdf', state: 'completed', path: '/Downloads/report (1).pdf' });
		downloads.fire({ filename: 'data.csv', state: 'completed' });
		assert.strictEqual(messages.length, 0);
		assert.strictEqual(model.visible, true);
		downloads.fire({ filename: 'notes.txt', state: 'failed' });
		assert.deepStrictEqual(messages, ['Failed to download notes.txt']);
		service.setActiveView('build');
		downloads.fire({ filename: 'hidden.txt', state: 'failed' });
		service.dispose();
		downloads.fire({ filename: 'ignored.txt', state: 'failed' });
		assert.deepStrictEqual(messages, ['Failed to download notes.txt', 'closed']);
	});

	test('recomputes the titlebar inset and zoom without reloading Work', async () => {
		const { service, states, bounds, title, calls } = setup();
		const level = getZoomLevel(mainWindow);
		const factor = getZoomFactor(mainWindow);
		service.setActiveView('work');
		await timeout(0);
		try {
			title.style.height = '44px';
			setZoomFactor(0.8, mainWindow);
			setZoomLevel(level - 1, mainWindow);
			assert.strictEqual(bounds.at(-1)?.y, 44);
			assert.strictEqual(bounds.at(-1)?.height, 356);
			assert.strictEqual(bounds.at(-1)?.zoomFactor, 0.8);
			assert.strictEqual(states.at(-1)?.zoomFactor, 0.8);
			assert.strictEqual(calls.filter(c => c.startsWith('http')).length, 1);
		} finally {
			setZoomFactor(factor, mainWindow);
			setZoomLevel(level, mainWindow);
		}
	});

	test('pauses for overlapping Quick Input and resumes without a second load', async () => {
		const { root, service, model, calls } = setup();
		service.setActiveView('work');
		await timeout(0);
		const picker = append(root, $('.quick-input-widget'));
		picker.style.cssText = 'position:absolute; top:50px; left:10px; width:200px; height:100px; z-index:2550; display:block';
		const frame = () => new Promise(resolve => mainWindow.requestAnimationFrame(resolve));
		await frame();
		await frame();
		assert.strictEqual(model.visible, false);
		picker.remove();
		await frame();
		assert.strictEqual(model.visible, true);
		assert.strictEqual(calls.filter(c => c.startsWith('http')).length, 1);
	});

	test('the Work command palette offers only window commands and dispatches the selection', async () => {
		const { service, instantiation } = setup();
		service.setActiveView('work');
		const selected = 'workbench.action.aexus.switchToBuild';
		store.add(MenuRegistry.addCommand({ id: 'test.buildCommand', title: 'Build Command' }));
		const commands: string[] = [];
		instantiation.stub(ICommandService, { executeCommand: async <T>(id: string) => { commands.push(id); return undefined as T; } });
		instantiation.stub(IQuickInputService, 'pick', async (items: IQuickPickItem[]) => {
			assert.ok(items.every(item => workViewGlobalCommands.has(item.id!) && item.id !== ShowAllCommandsAction.ID));
			return items.find(item => item.id === selected);
		});
		await instantiation.invokeFunction(accessor => new ShowAllCommandsAction().run(accessor));
		assert.deepStrictEqual(commands, [selected]);
	});

	test('native Work menus omit Build actions and empty menus without losing window commands', () => {
		const { service, instantiation } = setup();
		const windowCommand = 'workbench.action.aexus.switchToBuild';
		const pluginCommand = 'workbench.action.aexus.showPlugins';
		const contextKeyService = instantiation.get(IContextKeyService);
		const menu = (...ids: string[]) => ({ getActions: () => [['navigation', ids.map(id =>
			new MenuItemAction({ id, title: id }, undefined, undefined, undefined, undefined, contextKeyService, upcastPartial<ICommandService>({}))
		)]] });
		const control = Object.create(NativeMenubarControl.prototype);
		Object.assign(control, {
			contextKeyService, keybindingService: instantiation.get(IKeybindingService),
			topLevelTitles: { File: 'File', View: 'View' },
			menus: { File: menu(pluginCommand), View: menu(pluginCommand, windowCommand) },
		});
		const read = () => {
			const data: IMenubarData = { menus: {}, keybindings: {} };
			assert.ok(control.getMenubarMenus(data));
			return data.menus;
		};
		service.setActiveView('work');
		assert.deepStrictEqual(read(), { View: { items: [{ id: windowCommand, label: windowCommand }] } });
		service.setActiveView('build');
		assert.strictEqual(read().File.items[0].id, pluginCommand);
	});

	test('reopening the command palette after zoom uses the visible width even with stale layout dimensions', () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const root = append(mainWindow.document.body, $('.monaco-workbench.aexus-work-mode-active'));
		store.add({ dispose: () => root.remove() });
		root.style.cssText = 'position:fixed; inset:0; height:550px';
		Object.assign(instantiation.get(IWorkbenchLayoutService), {
			activeContainer: root, mainContainer: root, activeContainerDimension: { width: 1440, height: 900 },
		});
		const picker = store.add(instantiation.get(IQuickInputService).createQuickPick());
		picker.items = [{ label: 'Switch to Build' }];
		for (const width of [1000, 500, 1000]) {
			root.style.width = width + 'px';
			picker.show();
			const bounds = root.querySelector('.quick-input-widget')!.getBoundingClientRect();
			const visibleWidth = Math.min(width, mainWindow.innerWidth);
			assert.ok(bounds.left >= 0 && bounds.right <= visibleWidth, JSON.stringify(bounds));
			assert.ok(Math.abs(bounds.width - Math.min(600, visibleWidth * 0.62)) <= 2);
			picker.hide();
		}
	});

	test('answers permission requests only for trusted capabilities and opens web links externally', async () => {
		const { service, instantiation, permissions, external, calls } = setup();
		const origin = 'http://127.0.0.1:1234';
		instantiation.stub(IOpenerService, {
			open: async (uri, options) => {
				assert.deepStrictEqual(options, { openExternal: true });
				calls.push(uri.toString());
				return true;
			},
		});
		service.setActiveView('work');
		await timeout(0);
		permissions.fire({ origin, category: PermissionCategory.Clipboard });
		permissions.fire({ origin, category: PermissionCategory.Microphone });
		permissions.fire({ origin, category: PermissionCategory.Camera });
		permissions.fire({ origin: 'https://example.org', category: PermissionCategory.Microphone });
		external.fire('https://example.org/test');
		external.fire('command:workbench.action.quit');
		assert.deepStrictEqual(calls.slice(4), [origin + ':allow', origin + ':allow', origin + ':deny', 'https://example.org:deny', 'https://example.org/test']);
	});

	test('closing a window during startup never creates a view or stops the daemon', async () => {
		const { service, calls, root } = setup();
		service.setActiveView('work');
		service.dispose();
		await timeout(0);
		assert.deepStrictEqual(calls, ['ensureStarted']);
		assert.strictEqual(root.querySelector('.aexus-work-view'), null);
	});

	test('only dispatches allowed complete keybindings while Work is active', async () => {
		const { service, instantiation, keys } = setup();
		let dispatched = 0;
		let commandId = 'workbench.action.closeActiveEditor';
		instantiation.stub(IKeybindingService, {
			softDispatch: () => commandId ? { kind: ResultKind.KbFound, commandId, commandArgs: undefined, isBubble: false } : { kind: ResultKind.MoreChordsNeeded },
			dispatchEvent: () => { dispatched++; return true; },
		});
		service.setActiveView('work');
		await timeout(0);
		const press = (shiftKey = false) => keys.fire({ code: 'KeyW', key: 'w', keyCode: 87, metaKey: isMacintosh, altKey: false, ctrlKey: !isMacintosh, shiftKey, repeat: false });
		press();
		commandId = '';
		press();
		commandId = 'workbench.action.aexus.showPlugins';
		press(true);
		commandId = 'aexus.agentEngines.secretaryDocs';
		press(true);
		assert.strictEqual(dispatched, 0);
		commandId = 'workbench.action.closeWindow';
		press(); // plain Cmd/Ctrl+W must never close an empty Build window
		assert.strictEqual(dispatched, 0);
		press(true);
		service.setActiveView('build');
		press(true);
		assert.strictEqual(dispatched, 1);
	});

	test('desktop reset zoom binds both zero keys and passes the Work command gate', async () => {
		const commandId = 'workbench.action.zoomReset';
		if (!CommandsRegistry.getCommand(commandId)) {
			store.add(registerAction2(ZoomResetAction));
		}
		for (const os of [OperatingSystem.Macintosh, OperatingSystem.Windows, OperatingSystem.Linux]) {
			const mac = os === OperatingSystem.Macintosh;
			const bindings = KeybindingsRegistry.getDefaultKeybindingsForOS(os).filter(item => item.command === commandId);
			for (const code of [KeyCode.Digit0, KeyCode.Numpad0]) {
				const chord = new KeyCodeChord(!mac, false, false, mac, code);
				assert.ok(bindings.some(item => item.keybinding?.chords[0].equals(chord)));
			}
		}
		const { service, instantiation, keys } = setup();
		const mapper = new MacLinuxKeyboardMapper(true, {
			Digit0: { value: '0', withShift: ')', withAltGr: 'º', withShiftAltGr: '‚' },
		}, false, OperatingSystem.Macintosh);
		const bindings = KeybindingsRegistry.getDefaultKeybindingsForOS(OperatingSystem.Macintosh)
			.filter(item => item.command === commandId)
			.flatMap(item => mapper.resolveKeybinding(item.keybinding!).map(binding =>
				new ResolvedKeybindingItem(binding, commandId, undefined, item.when ?? undefined, true, null, false)));
		const resolver = new KeybindingResolver(bindings, [], () => { });
		assert.strictEqual(resolver.lookupPrimaryKeybinding(commandId, instantiation.get(IContextKeyService))?.resolvedKeybinding?.getElectronAccelerator(), 'Cmd+0');
		const dispatched: KeyCode[] = [];
		instantiation.stub(IKeybindingService, {
			softDispatch: event => resolver.resolve({ getValue: () => undefined }, [], mapper.resolveKeyboardEvent(event).getDispatchChords()[0]!),
			dispatchEvent: event => { dispatched.push(event.keyCode); return true; },
		});
		service.setActiveView('work');
		await timeout(0);
		for (const [code, keyCode] of [['Digit0', 48], ['Numpad0', 96], ['Numpad0', 45], ['Insert', 45]] as const) {
			keys.fire({ code, key: keyCode === 45 ? 'Insert' : '0', keyCode, metaKey: true, altKey: false, ctrlKey: false, shiftKey: false, repeat: false });
		}
		assert.deepStrictEqual(dispatched, [KeyCode.Digit0, KeyCode.Numpad0, KeyCode.Insert]);
	});

	test('registers the platform-specific toggle shortcut', () => {
		for (const os of [OperatingSystem.Macintosh, OperatingSystem.Windows, OperatingSystem.Linux]) {
			const mac = os === OperatingSystem.Macintosh;
			const toggle = KeybindingsRegistry.getDefaultKeybindingsForOS(os).find(item => item.command === 'workbench.action.aexus.toggleBuildWork');
			assert.deepStrictEqual(toggle?.keybinding?.chords, [new KeyCodeChord(true, false, !mac, mac, KeyCode.KeyW)]);
		}
	});
});
