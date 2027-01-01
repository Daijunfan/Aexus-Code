/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { getZoomFactor, getZoomLevel, setZoomFactor, setZoomLevel } from '../../../../../base/browser/browser.js';
import { $, append } from '../../../../../base/browser/dom.js';
import { registerOverlayAnchor } from '../../../../../base/browser/overlayLayoutElement.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { KeyCode } from '../../../../../base/common/keyCodes.js';
import { KeyCodeChord } from '../../../../../base/common/keybindings.js';
import { isMacintosh, OperatingSystem } from '../../../../../base/common/platform.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { MenuItemAction, MenuRegistry, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { IWorkDownloadEvent, IWorkViewSync } from '../../../../../platform/workView/common/workView.js';
import { PermissionCategory } from '../../../../../platform/browserView/common/browserPermissions.js';
import { BrowserViewStorageScope, IBrowserViewPermissionRequestEvent, IBrowserViewBounds, IBrowserViewKeyDownEvent, IBrowserViewLoadingEvent, IBrowserViewNavigationEvent } from '../../../../../platform/browserView/common/browserView.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { BrowserOverlayManager } from '../../../browserView/electron-browser/overlayManager.js';
import { EXPLORE_CHANNEL_NAME, EXPLORE_STORAGE, IExploreViewSync } from '../../../../../platform/explore/common/explore.js';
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
import { IViewDescriptorService } from '../../../../common/views.js';
import { ZoomResetAction } from '../../../../electron-browser/actions/windowActions.js';
import { NativeMenubarControl } from '../../../../electron-browser/parts/titlebar/menubarControl.js';
import { MacLinuxKeyboardMapper } from '../../../../services/keybinding/common/macLinuxKeyboardMapper.js';
import { IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { AexusExploreViewContext, AexusWorkViewContext, IWorkViewService, workViewGlobalCommands } from '../../../../services/workView/common/workView.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestLifecycleService } from '../../../../test/common/workbenchTestServices.js';
import { AdeActiveSessionsViewPane } from '../../../ade/browser/adeActiveSessionsView.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../../browserView/common/browserView.js';
import { ShowAllCommandsAction } from '../../../quickaccess/browser/commandsQuickAccess.js';
import { WorkViewService } from '../../electron-browser/workView.contribution.js';

suite('Aexus Work view', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function setup(creationGate?: Promise<void>) {
		store.add(BrowserOverlayManager.forWindow(mainWindow));
		const instantiation = workbenchInstantiationService(undefined, store);
		const root = append(mainWindow.document.body, $('.monaco-workbench'));
		root.style.cssText = 'position:fixed; inset:0; width:540px; height:400px';
		store.add({ dispose: () => root.remove() });
		const title = append(root, $('.part.titlebar'));
		title.style.height = '37px';
		const focusPart = sinon.spy();
		instantiation.stub(IWorkbenchLayoutService, {
			mainContainer: root, getContainer: () => title, isVisible: () => true, focusPart,
			onDidLayoutMainContainer: Event.None, onDidChangePartVisibility: Event.None,
		});
		const calls: string[] = [];
		const channels: string[] = [];
		const states: IWorkViewSync[] = [];
		const bounds: IBrowserViewBounds[] = [];
		const downloads = store.add(new Emitter<IWorkDownloadEvent>());
		const themeRequests = store.add(new Emitter<'light' | 'dark'>());
		const permissions = store.add(new Emitter<IBrowserViewPermissionRequestEvent>());
		const external = store.add(new Emitter<string>());
		const keys = store.add(new Emitter<IBrowserViewKeyDownEvent>());
		const navigation = store.add(new Emitter<IBrowserViewNavigationEvent>());
		const loading = store.add(new Emitter<IBrowserViewLoadingEvent>());
		const createModel = (id: string) => {
			let visible = false;
			return upcastPartial<IBrowserViewModel>({
				id, url: 'about:blank',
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
		};
		const model = createModel('work-1');
		const second = createModel('second');
		let created = 0;
		instantiation.stub(IBrowserViewWorkbenchService, {
			createExternalBrowserView: async (url, source, owner, options) => {
				const session = calls.at(-1) === 'getURL' ? { scope: BrowserViewStorageScope.Workspace, affinity: EXPLORE_STORAGE } : { scope: BrowserViewStorageScope.Ephemeral };
				assert.deepStrictEqual([source, owner, options], [undefined, undefined, { session, backgroundThrottling: false }]);
				calls.push(url);
				await creationGate;
				return created++ === 0 ? model : second;
			},
		});
		const ready = { state: 'ready', url: 'http://127.0.0.1:1234/' };
		let offline = false;
		instantiation.stub(IMainProcessService, {
			getChannel: channel => {
				assert.ok(channel === 'aexusWork' || channel === EXPLORE_CHANNEL_NAME);
				channels.push(channel);
				return {
					listen: <T>(event: string) => {
						if (event === 'onDidRequestTheme') { return themeRequests.event as Event<T>; }
						return downloads.event as Event<T>;
					},
					call: async <T>(command: string, args: unknown[]) => {
						if (command === 'syncWorkView' || command === 'syncExploreView') {
							states.push(args[1] as IWorkViewSync);
							return undefined as T;
						}
						calls.push([command, ...args].filter(Boolean).join(':'));
						if (channel === EXPLORE_CHANNEL_NAME) {
							assert.strictEqual(command, 'getURL');
							return (ready.url + 'news') as T;
						}
						if (offline) { throw new Error('Nexus is offline'); }
						return (command === 'getWorkURL' || command === 'attachWorkView' ? new URL(ready.url).origin : undefined) as T;
					},
				};
			},
		});
		const service = store.add(instantiation.createInstance(WorkViewService));
		instantiation.set(IWorkViewService, service);
		const run = (command: string) => instantiation.invokeFunction(CommandsRegistry.getCommand('workbench.action.aexus.' + command)!.handler);
		return { service, instantiation, second, focusPart, channels, calls, states, bounds, model, run, root, title, keys, navigation, loading, permissions, external, downloads, themeRequests, setOffline: (value: boolean) => offline = value };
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
		assert.deepStrictEqual(calls, ['getWorkURL', 'about:blank', 'attachWorkView:work-1', 'http://127.0.0.1:1234/?embed=1&theme=dark']);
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
		assert.deepStrictEqual(channels, ['aexusWork']);
		assert.deepStrictEqual(calls.slice(4), ['dispose']);
	});

	test('Nexus keeps its own secretary mounted and gives the native page its full width back on close', async () => {
		const { service, instantiation, root, bounds, model } = setup();
		instantiation.stub(IViewDescriptorService, { getViewLocationById: () => null, onDidChangeLocation: Event.None });
		const loading = new DeferredPromise<undefined>();
		const open = sinon.stub(AdeActiveSessionsViewPane.prototype, 'openSecretary').returns(loading.p);
		store.add({ dispose: () => open.restore() });
		service.setActiveView('work');
		await timeout(0);
		assert.strictEqual(root.querySelector('.aexus-work-secretary'), null);
		assert.strictEqual(service.handleEmbeddedSecretary('toggle'), true);
		const sidebar = root.querySelector<HTMLElement>('.aexus-work-secretary')!;
		assert.ok(sidebar.querySelector('.ade-side-chat-host'));
		assert.strictEqual(sidebar.querySelector('.ade-active-sessions-pane'), null);
		assert.ok(sidebar.offsetWidth > 0 && sidebar.offsetWidth < root.clientWidth);
		assert.strictEqual(bounds.at(-1)?.width, root.clientWidth - sidebar.offsetWidth);
		assert.strictEqual(model.visible, true);
		service.setActiveView('build');
		assert.strictEqual(sidebar.hidden, true);
		assert.strictEqual(service.handleEmbeddedSecretary('toggle'), false);
		service.setActiveView('work');
		assert.strictEqual(sidebar.hidden, false);
		assert.strictEqual(root.querySelector('.aexus-work-secretary'), sidebar);
		service.handleEmbeddedSecretary('toggle');
		await loading.complete(undefined);
		await timeout(0);
		assert.ok(open.calledOnce);
		assert.strictEqual(sidebar.hidden, true);
		assert.strictEqual(mainWindow.document.activeElement, root.querySelector('.aexus-work-view'));
		assert.strictEqual(bounds.at(-1)?.width, root.clientWidth);
		service.dispose();
		assert.strictEqual(root.querySelector('.aexus-work-secretary'), null);
	});

	test('Insight gets a single sidebar command even when focus is still in the titlebar', async () => {
		const { service, states, navigation, model, loading } = setup();
		const actions = () => (states as IExploreViewSync[]).map(state => state.secretary).filter(Boolean);
		assert.strictEqual(service.handleEmbeddedSecretary('toggle'), false);
		service.setActiveView('explore');
		service.handleEmbeddedSecretary('open');
		await timeout(0);
		assert.deepStrictEqual(actions(), ['open']);
		service.handleEmbeddedSecretary('toggle');
		navigation.fire(upcastPartial<IBrowserViewNavigationEvent>({ url: model.url }));
		loading.fire({ loading: false });
		assert.strictEqual(service.activeView, 'explore');
		service.setActiveView('work');
		await timeout(0);
		service.setActiveView('explore');
		assert.deepStrictEqual(actions(), ['open', 'toggle']);
	});

	test('restores Explore independently, reuses separate views and focuses the editor only on return to Build', async () => {
		const { service, instantiation, channels, calls, run, root, model, second, focusPart } = setup();
		const storage = instantiation.get(IStorageService);
		const context = instantiation.get(IContextKeyService);
		storage.store('aexus.workView.active', 'invalid', StorageScope.PROFILE, StorageTarget.USER);
		service.restore();
		assert.strictEqual(service.activeView, 'build');
		assert.deepStrictEqual(channels, []);
		storage.store('aexus.workView.active', 'explore', StorageScope.PROFILE, StorageTarget.USER);
		service.restore();
		await timeout(0);
		assert.deepStrictEqual(channels, [EXPLORE_CHANNEL_NAME]);
		assert.deepStrictEqual(calls, ['getURL', 'about:blank', 'http://127.0.0.1:1234/news?embed=1&theme=dark']);
		const check = (work: boolean, explore: boolean) => {
			assert.strictEqual(AexusWorkViewContext.getValue(context), work);
			assert.strictEqual(AexusExploreViewContext.getValue(context), explore);
			assert.strictEqual(root.classList.contains('aexus-work-mode-active'), work);
			assert.strictEqual(root.classList.contains('aexus-explore-mode-active'), explore);
			assert.strictEqual(second.visible, work);
			assert.strictEqual(model.visible, explore);
		};
		check(false, true);
		run('toggleBuildWork');
		await timeout(0);
		check(true, false);
		run('switchToExplore');
		check(false, true);
		assert.strictEqual(storage.get('aexus.workView.active', StorageScope.PROFILE), 'explore');
		assert.strictEqual(focusPart.callCount, 0);
		run('toggleExplore');
		check(false, false);
		run('switchToWork');
		run('toggleBuildWork');
		assert.deepStrictEqual(focusPart.args, [[Parts.EDITOR_PART, mainWindow], [Parts.EDITOR_PART, mainWindow]]);
		assert.deepStrictEqual(channels, [EXPLORE_CHANNEL_NAME, 'aexusWork']);
		assert.strictEqual(calls.filter(url => url.startsWith('http')).length, 2);
	});

	test('Explore uses the independent website, retries failed navigation and syncs theme', async () => {
		const { service, instantiation, model, calls, states, root, loading, bounds } = setup();
		const url = 'http://127.0.0.1:1234';
		const status = () => root.querySelector<HTMLElement>('.aexus-explore-status')!;
		const loads = () => calls.filter(call => call.startsWith('http'));
		service.setActiveView('explore');
		await timeout(0);
		assert.deepStrictEqual(loads(), [url + '/news?embed=1&theme=dark']);
		assert.strictEqual(bounds.at(-1)?.y, 37);
		(instantiation.get(IThemeService) as TestThemeService).setTheme(new TestColorTheme({}, ColorScheme.LIGHT));
		assert.ok(model.visible && status().hidden);
		assert.strictEqual(loads().length, 1);
		assert.deepStrictEqual(states.at(-1), { visible: true, theme: 'light', zoomFactor: getZoomFactor(mainWindow) });
		loading.fire({ loading: false, error: { url, errorCode: -102, errorDescription: 'Connection refused' } });
		assert.ok(!model.visible && status().textContent?.includes('Connection refused'));
		status().querySelector('button')!.click();
		await timeout(0);
		assert.strictEqual(calls.filter(c => c === 'getURL').length, 2);
		assert.strictEqual(loads()[1], url + '/news?embed=1&theme=light');
		service.setActiveView('build');
		await timeout(0);
		assert.strictEqual(states.at(-1)?.visible, false);
		service.setActiveView('explore');
		assert.ok(model.visible);
		assert.strictEqual(loads().length, 2);
	});

	test('Explore recovers after a long outage without counting duplicate failures or reloading after success', async () => {
		const { service, model, loading, root } = setup();
		const load = sinon.stub().rejects(new Error('ERR_CONNECTION_REFUSED (-102)'));
		load.onCall(7).resolves();
		model.loadURL = load;
		const clock = sinon.useFakeTimers();
		try {
			service.setActiveView('explore');
			await clock.tickAsync(500);
			loading.fire({ loading: false, error: { url: model.url, errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED' } });
			await clock.tickAsync(500);
			assert.strictEqual(load.callCount, 2);
			await clock.tickAsync(14_000);
			assert.strictEqual(load.callCount, 6);
			const status = root.querySelector<HTMLElement>('.aexus-explore-status')!;
			assert.ok(status.textContent?.includes('reconnect automatically'));
			assert.ok(status.querySelector('span')!.title.includes('ERR_CONNECTION_REFUSED'));
			await clock.tickAsync(29_999);
			assert.strictEqual(load.callCount, 6);
			await clock.tickAsync(1);
			assert.strictEqual(load.callCount, 7);
			assert.ok(!model.visible);
			await clock.tickAsync(30_000);
			assert.ok(model.visible);
			assert.ok(status.hidden);
			await clock.tickAsync(60_000);
			assert.strictEqual(load.callCount, 8);
		} finally {
			clock.restore();
		}
	});

	test('Explore stops retrying certificate failures and cancels pending retries on hide and disposal', async () => {
		const { service, model, root } = setup();
		const load = sinon.stub().rejects(new Error('ERR_CERT_AUTHORITY_INVALID'));
		model.loadURL = load;
		const clock = sinon.useFakeTimers();
		try {
			service.setActiveView('explore');
			await clock.tickAsync(75_000);
			assert.strictEqual(load.callCount, 6);
			load.rejects(new Error('ERR_CONNECTION_REFUSED'));
			root.querySelector<HTMLButtonElement>('.aexus-explore-status button')!.click();
			await clock.tickAsync(15_000);
			assert.strictEqual(load.callCount, 12);
			service.setActiveView('build');
			await clock.tickAsync(60_000);
			assert.strictEqual(load.callCount, 12);
			service.setActiveView('explore');
			await clock.tickAsync(0);
			assert.strictEqual(load.callCount, 13);
			service.dispose();
			await clock.tickAsync(60_000);
			assert.strictEqual(load.callCount, 13);
		} finally {
			clock.restore();
		}
	});

	test('Explore covers native Build surfaces even during a website outage and restores them on exit', async () => {
		const { root, service, model, loading } = setup();
		const anchor = append(root, $('div'));
		anchor.style.height = '100px';
		const hidden: boolean[] = [];
		store.add(registerOverlayAnchor(anchor, { setHidden: value => hidden.push(value) }));
		service.setActiveView('explore');
		await timeout(0);
		loading.fire({ loading: false, error: { url: model.url, errorCode: -102, errorDescription: 'Offline' } });
		assert.deepStrictEqual(hidden, [true]);
		assert.strictEqual(model.visible, false);
		service.setActiveView('build');
		assert.deepStrictEqual(hidden, [true, false]);
	});

	test('Explore rejects stale startup and disposes a late website view', async () => {
		const creation = new DeferredPromise<void>();
		const { service, root, calls } = setup(creation.p);
		service.setActiveView('explore');
		await timeout(0);
		assert.ok(root.querySelector('.aexus-explore-status'));
		service.setActiveView('build');
		service.dispose();
		await creation.complete();
		await timeout(0);
		assert.deepStrictEqual(calls, ['getURL', 'about:blank', 'dispose']);
		assert.strictEqual(root.querySelector('.aexus-explore-view'), null);
	});

	test('Explore permits only same-origin clipboard access, opens web links and blocks Build shortcuts', async () => {
		const { service, instantiation, permissions, external, calls, title, root, keys } = setup();
		const origin = 'http://127.0.0.1:1234';
		const dispatchEvent = sinon.stub().returns(true);
		let commandId = 'aexus.agentEngines.secretaryDocs';
		instantiation.stub(IKeybindingService, {
			softDispatch: () => ({ kind: ResultKind.KbFound, commandId, commandArgs: undefined, isBubble: false }),
			dispatchEvent,
		});
		instantiation.stub(IOpenerService, {
			open: async (uri, options) => {
				assert.deepStrictEqual(options, { openExternal: true });
				calls.push(uri.toString());
				return true;
			},
		});
		service.setActiveView('explore');
		await timeout(0);
		permissions.fire({ origin, category: PermissionCategory.Clipboard });
		permissions.fire({ origin, category: PermissionCategory.Microphone });
		permissions.fire({ origin: 'https://example.org', category: PermissionCategory.Clipboard });
		external.fire('https://example.org/test');
		external.fire('command:workbench.action.quit');
		assert.deepStrictEqual(calls.slice(3), [origin + ':allow', origin + ':deny', 'https://example.org:deny', 'https://example.org/test']);
		const press = () => keys.fire({ code: 'KeyP', key: 'p', keyCode: 80, metaKey: true, shiftKey: true, ctrlKey: false, altKey: false, repeat: false });
		press();
		for (const target of [title, root.querySelector('.aexus-explore-status button')!]) {
			const event = new KeyboardEvent('keydown', { bubbles: true, key: 'p' });
			const stop = sinon.spy(event, 'stopPropagation');
			target.dispatchEvent(event);
			assert.ok(stop.calledOnce);
		}
		commandId = 'workbench.action.showCommands';
		press();
		assert.strictEqual(dispatchEvent.callCount, 1);
	});

	test('arrow keys wrap through Build, Work and Explore with a single selected tab', () => {
		const { service, title } = setup();
		store.add(createWorkspaceViewSwitch(title, service));
		const tabs = [...title.querySelectorAll<HTMLButtonElement>('[role=tab]')];
		for (const [index, key, next] of [[0, 'ArrowLeft', 2], [2, 'ArrowRight', 0], [0, 'ArrowRight', 1], [1, 'ArrowRight', 2], [2, 'ArrowLeft', 1]] as const) {
			tabs[index].dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
			assert.strictEqual(mainWindow.document.activeElement, tabs[next]);
			assert.deepStrictEqual(tabs.filter(button => button.tabIndex === 0 && button.getAttribute('aria-selected') === 'true'), [tabs[next]]);
			assert.strictEqual(service.activeView, tabs[next].dataset.viewMode);
		}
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

	test('narrow titlebar keeps all tabs and project navigation space, including on connection failure and retry', async () => {
		const { service, root, title, setOffline, model } = setup();
		const bar = append(title, $('.titlebar-container.has-center'));
		bar.style.cssText = 'width:320px; --editor-start:120px';
		const navigation = append(append(bar, $('.titlebar-left')), $('.project-navigation-toolbar'));
		const center = append(bar, $('.titlebar-center'));
		store.add(createWorkspaceViewSwitch(center, service));
		const [build, work, explore] = center.querySelectorAll<HTMLButtonElement>('[role=tab]');
		assert.strictEqual(center.querySelector('[role=tablist]')?.getAttribute('aria-label'), 'Workspace View');
		assert.strictEqual(build.getAttribute('aria-selected'), 'true');
		assert.deepStrictEqual([build, work, explore].map(button => button.textContent), ['Code', 'Nexus', 'Insight']);
		assert.ok([build, work, explore].every(tab => tab.offsetWidth >= 50 && tab.scrollWidth <= tab.clientWidth));
		const left = work.getBoundingClientRect().left;
		setOffline(true);
		work.click();
		await timeout(0);
		assert.strictEqual(work.getAttribute('aria-selected'), 'true');
		assert.strictEqual(mainWindow.getComputedStyle(navigation).visibility, 'hidden');
		assert.strictEqual(work.getBoundingClientRect().left, left);
		assert.ok(root.querySelector('[role=status]')?.textContent?.includes('Nexus is offline'));
		setOffline(false);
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
			for (const view of ['build', 'work', 'explore', 'build'] as const) {
				service.setActiveView(view);
				actions.style.width = view === 'build' ? (width === 360 ? '56px' : '112px') : '28px';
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
				assert.strictEqual(mainWindow.getComputedStyle(command).visibility, view === 'build' ? 'visible' : 'hidden');
				if (width === 1440) {
					assert.strictEqual(rect.left, 310);
				}
			}
		}
	});

	test('coalesces rapid retries and ignores a late load after a navigation failure', async () => {
		const creation = new DeferredPromise<void>();
		const load = new DeferredPromise<void>();
		const { service, calls, model, root, loading, setOffline } = setup(creation.p);
		model.loadURL = async () => { calls.push('load'); await load.p; };
		setOffline(true);
		service.setActiveView('work');
		await timeout(0);
		const retry = root.querySelector<HTMLButtonElement>('.aexus-work-status button')!;
		setOffline(false);
		retry.click();
		assert.ok(retry.disabled);
		// Dispatch directly to exercise the host guard even when the button is disabled.
		retry.dispatchEvent(new MouseEvent('click'));
		await timeout(0);
		assert.deepStrictEqual(calls, ['getWorkURL', 'getWorkURL', 'about:blank']);
		await creation.complete();
		await timeout(0);
		loading.fire({ loading: false, error: { url: 'http://127.0.0.1:1234/', errorCode: -102, errorDescription: 'Nexus is unavailable.' } });
		retry.dispatchEvent(new MouseEvent('click'));
		await load.complete();
		await timeout(0);
		assert.deepStrictEqual(calls.slice(3), ['attachWorkView:work-1', 'load']);
		assert.strictEqual(model.visible, false);
		assert.strictEqual(root.querySelector('[role=status]')?.textContent, 'Nexus is unavailable.');
		assert.ok(!retry.disabled && !retry.hidden);
		retry.click();
		await timeout(0);
		assert.strictEqual(model.visible, true);
		assert.deepStrictEqual(calls.slice(5), ['getWorkURL', 'attachWorkView:work-1', 'load']);
	});

	test('disposes a late BrowserView when the host closes during creation', async () => {
		const creation = new DeferredPromise<void>();
		const { service, calls, root } = setup(creation.p);
		service.setActiveView('work');
		await timeout(0);
		service.dispose();
		await creation.complete();
		await timeout(0);
		assert.deepStrictEqual(calls, ['getWorkURL', 'about:blank', 'dispose']);
		assert.strictEqual(root.querySelector('.aexus-work-view'), null);
	});

	test('does not flash a failure on shutdown or after disposal', async () => {
		const { service, instantiation, loading, root } = setup();
		service.setActiveView('work');
		await timeout(0);
		const overlay = root.querySelector<HTMLElement>('.aexus-work-status')!;
		assert.ok(overlay.hidden);
		(instantiation.get(ILifecycleService) as TestLifecycleService).willShutdown = true;
		loading.fire({ loading: false, error: { url: 'http://127.0.0.1:1234/', errorCode: -102, errorDescription: 'Nexus is unavailable.' } });
		assert.ok(overlay.hidden);
		service.dispose();
		loading.fire({ loading: false, error: { url: 'http://127.0.0.1:1234/', errorCode: -102, errorDescription: 'Nexus is unavailable.' } });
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

	// The overlay manager batches DOM mutations in one frame, then the native view hides in the next.
	async function settleOverlay(): Promise<void> {
		await Event.toPromise(BrowserOverlayManager.forWindow(mainWindow).onDidChangeOverlayState);
		await new Promise(resolve => mainWindow.requestAnimationFrame(resolve));
	}

	for (const view of ['work', 'explore'] as const) {
		test(`${view} ignores passive toasts but pauses for the notification center`, async () => {
			const { root, service, model } = setup();
			service.setActiveView(view);
			await timeout(0);
			const toast = append(root, $('.notification-toast-container'));
			toast.style.cssText = 'position:absolute; top:50px; left:10px; width:200px; height:100px; z-index:2545; display:block';
			await settleOverlay();
			assert.strictEqual(model.visible, true);
			const center = append(root, $('.notifications-center'));
			center.style.cssText = toast.style.cssText;
			await settleOverlay();
			assert.strictEqual(model.visible, false);
			center.remove();
			await settleOverlay();
			assert.strictEqual(model.visible, true);
		});
	}

	test('pauses for overlapping Quick Input and resumes without a second load', async () => {
		const { root, service, model, calls } = setup();
		service.setActiveView('work');
		await timeout(0);
		const picker = append(root, $('.quick-input-widget'));
		picker.style.cssText = 'position:absolute; top:50px; left:10px; width:200px; height:100px; z-index:2550; display:block';
		await settleOverlay();
		assert.strictEqual(model.visible, false);
		picker.remove();
		await settleOverlay();
		assert.strictEqual(model.visible, true);
		assert.strictEqual(calls.filter(c => c.startsWith('http')).length, 1);
	});

	test('the Work and Explore command palette offers only window commands and dispatches the selection', async () => {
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
		service.setActiveView('explore');
		await instantiation.invokeFunction(accessor => new ShowAllCommandsAction().run(accessor));
		assert.deepStrictEqual(commands, [selected, selected]);
	});

	test('native Work and Explore menus omit Build actions and empty menus without losing window commands', () => {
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
		for (const view of ['work', 'explore'] as const) {
			service.setActiveView(view);
			assert.deepStrictEqual(read(), { View: { items: [{ id: windowCommand, label: windowCommand }] } });
		}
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
		picker.items = [{ label: 'Switch to Code' }];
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

	test('closing a window during discovery never creates a view', async () => {
		const { service, calls, root } = setup();
		service.setActiveView('work');
		service.dispose();
		await timeout(0);
		assert.deepStrictEqual(calls, ['getWorkURL']);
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
		commandId = 'workbench.action.ade.toggleSecretary';
		for (const repeat of [false, true]) {
			keys.fire({ code: 'KeyJ', key: 'j', keyCode: 74, metaKey: isMacintosh, ctrlKey: !isMacintosh, altKey: false, shiftKey: false, repeat });
		}
		assert.strictEqual(dispatched, 2);
		service.setActiveView('build');
		press(true);
		assert.strictEqual(dispatched, 2);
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
