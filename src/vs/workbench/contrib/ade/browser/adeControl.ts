/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { adeBi } from '../common/adeLocalization.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { getAdeDailyBilling, getAdeSessionBilling } from '../../../../platform/ade/common/adeBillingStore.js';
import { IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { normalizeAdeEngineId } from '../../../../platform/ade/common/adeModels.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import type { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { VIEW_ID } from '../../files/common/files.js';
import type { ExplorerView } from '../../files/browser/views/explorerView.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import { nativeSessionResource } from './adeNativeEditor.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { ChatAgentLocation } from '../../chat/common/constants.js';
import { ChatRequestQueueKind, IChatService } from '../../chat/common/chatService/chatService.js';
import { ADE_ACTIVE_SESSIONS_VIEW_ID, ADE_ADD_PROJECT_FOLDER_COMMAND_ID, ADE_REMOVE_PROJECT_COMMAND_ID, ADE_RENAME_PROJECT_COMMAND_ID, IAdeProjectsService, normalizeAdeShortEngineId } from '../common/ade.js';
import { getProjectIcon, setProjectIcon } from './adeProjectIcon.js';
import { AdeProjectTagColor, IAdeProjectTagsService, isValidProjectTagColor } from './adeProjectTags.js';
import { AdeSessionSelection, AdeSessionTree, type SessionNode, type SessionPlacement } from './adeSessionTree.js';
import { AdeSessionCategories, type AdeSessionTier, filterName, tierDisplayTitle } from './adeSessionCategories.js';
import type { AdeActiveSessionsViewPane, AdeSessionFilterTab } from './adeActiveSessionsView.js';
import { IAdeInterruptedSessionsService } from './adeInterruptedSessions.js';
import { AdePageTab } from './adePageTab.js';
import { ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID } from './adeSessionHibernation.js';
import { IAdeEngineSession, IAdeSessionsService, isGroupOnCurrentPage, openAgentSessionInEditor, sessionKey } from './adeSessionsService.js';

async function sessionInventory(sessions: IAdeSessionsService, active?: readonly IAdeEngineSession[]) {
	if (!active) {
		const snapshot = await sessions.getLiveStatus?.();
		if (!snapshot) { throw new Error('Live session status is unavailable.'); }
		active = [...(snapshot.runningSessions ?? []), ...(snapshot.waitingSessions ?? [])];
	}
	const byUri = new Map((await sessions.catalog()).map(row => [row.resource.toString(), row]));
	for (const row of active) { byUri.set(row.resource.toString(), row); }
	return [...byUri.values()];
}

function editorResource(editor: EditorInput | undefined): string | undefined {
	return (editor instanceof ChatEditorInput ? editor.sessionResource : nativeSessionResource(editor) ?? editor?.resource)?.toString();
}

function describe(s: IAdeEngineSession, interrupted?: IAdeInterruptedSessionsService) {
	return { uri: s.resource.toString(), nativeId: s.nativeId, provisional: !!s.provisional,
		status: s.running ? 'running' : 'idle',
		interrupted: Boolean(interrupted?.isSessionInterrupted(s.resource, s.nativeId)),
		parentUri: s.parentResource?.toString(), parentId: s.parentId, taskId: s.taskId,
		model: s.model, agentName: s.agentName, external: !!s.externalTurn,
		wakeAt: s.wakeAt, reason: s.wakeAt ? 'scheduledWake' : s.nativePending ? 'nativePending' : s.running ? 'progress' : s.waiting ? 'awaitingProgress' : undefined,
		host: s.projectUri.scheme === 'file' ? 'local' : s.projectUri.authority, project: s.projectUri.toString(), engine: s.engineId.slice(6), title: s.label, titlePending: !!s.titlePending, running: !!s.running, suspended: !!s.waiting, updated: s.updated };
}

function describePosition(node: SessionNode, depth?: number, interrupted?: IAdeInterruptedSessionsService) {
	return { ...describe(node.session, interrupted), visualParent: node.parent?.key ?? null, depth, collapsed: node.collapsed, childCount: node.children.length };
}

function required(value: string | undefined, name: string): string {
	if (!value?.trim()) { throw new Error('Missing ' + name); }
	return value;
}

function historyPage(limit = '10', before = '0') {
	const count = Number(limit);
	const offset = Number(before);
	if (!Number.isInteger(count) || count < 1 || count > 100 || !Number.isSafeInteger(offset) || offset < 0) {
		throw new Error('Expected 1–100 messages and a non-negative offset');
	}
	return { count, offset };
}

async function send(chat: IChatService, uri: URI, message: string, wait: boolean) {
	required(message, 'message');
	const ref = await chat.acquireOrLoadSession(uri, ChatAgentLocation.Chat, CancellationToken.None, 'ADE CLI');
	if (!ref) { throw new Error('Cannot load ' + uri); }
	let background = false;
	try {
		let result = await chat.sendRequest(uri, message, {
			location: ChatAgentLocation.Chat, agentIdSilent: uri.scheme,
			queue: ref.object.requestInProgress.get() ? ChatRequestQueueKind.Queued : undefined,
		});
		if (result.kind === 'rejected') { throw new Error(result.reason); }
		const finish = async () => {
			while (result.kind === 'queued') { result = await result.deferred; }
			if (result.kind === 'rejected') { throw new Error(result.reason); }
			const response = await result.data.responseCreatedPromise;
			await result.data.responseCompletePromise;
			if (response.isCanceled) { throw new Error('Turn cancelled'); }
			if (response.result?.errorDetails) { throw new Error(response.result.errorDetails.message); }
			return { uri: uri.toString(), status: 'completed', reply: response.response.toString() };
		};
		if (wait) { return await finish(); }
		background = true;
		const completion = finish().finally(() => ref.dispose());
		void completion.catch(error => console.warn('ADE background turn', error));
		return { uri: uri.toString(), status: result.kind };
	} finally {
		if (!background) { ref.dispose(); }
	}
}

CommandsRegistry.registerCommand('aexus.ade.control', async (accessor, args: string[]) => {
	const projects = accessor.get(IAdeProjectsService);
	const notifications = accessor.get(INotificationService);
	const sessions = accessor.get(IAdeSessionsService);
	const views = accessor.get(IViewsService);
	const editors = accessor.get(IEditorService);
	const factory = accessor.get(IInstantiationService);
	const navigation = accessor.get(IProjectNavigationService);
	const chosen = navigation.focusedProject ?? navigation.selectedProject ?? navigation.orderedProjects[0];
	const currentProject = projects.projects.find(p => p.uri.toString() === chosen?.uri.toString()) ?? projects.selectedProject;
	const commands = accessor.get(ICommandService);
	const chat = accessor.get(IChatService);
	if (args[0] === 'session' && args[1] === 'category') { args = args.slice(1); }
	if (args[0] === 'panel' && args[1] === 'category') { args = ['category', 'show', ...args.slice(2)]; }
	const wait = args[0] !== 'category' && args[0] !== 'page' && args.at(-1) === '--wait';
	if (wait) { args.pop(); }
	const [group, verb, first, second, third, fourth] = args;
	const orderedProjectEntries = () => {
		const byKey = new Map<string, { readonly name: string; readonly uri: URI }>();
		const ordered: { readonly name: string; readonly uri: URI }[] = [];
		const pushUnique = (name: string, uri: URI) => {
			const key = uri.toString();
			if (!byKey.has(key)) {
				const item = { name, uri };
				byKey.set(key, item);
				ordered.push(item);
			}
		};
		for (const folder of navigation.orderedProjects) {
			pushUnique(folder.name, folder.uri);
		}
		for (const p of projects.projects) {
			pushUnique(p.name, p.uri);
		}
		return ordered;
	};
	const projectTags = (() => {
		try { return accessor.get(IAdeProjectTagsService); } catch { return undefined; }
	})();
	const interrupted = (() => {
		try { return accessor.get(IAdeInterruptedSessionsService); } catch { return undefined; }
	})();
	const groupsService = (() => {
		try { return accessor.get(IEditorGroupsService); } catch { return undefined; }
	})();
	const describeSession = (s: IAdeEngineSession) => describe(s, interrupted);
	const describePos = (node: SessionNode, depth?: number) => describePosition(node, depth, interrupted);
	const runHibernate = async (action?: string) => {
		if (action === 'status') {
			const allGroups = groupsService?.groups ?? [];
			let totalTabs = 0;
			let hibernatedTabs = 0;
			for (const g of allGroups) {
				for (const ed of g.editors) {
					totalTabs++;
					if (ed instanceof AdePageTab || ed.typeId === 'workbench.input.adePageTab') {
						hibernatedTabs++;
					}
				}
			}
			return {
				totalTabs,
				hibernatedTabs,
				liveTabs: totalTabs - hibernatedTabs,
				interruptedCount: interrupted?.getInterruptedSessions().length ?? 0,
			};
		}
		if (action && action !== 'run') {
			throw new Error('Expected hibernate [run|status]');
		}
		const hibernatedCount = (await commands.executeCommand<number>(ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID)) ?? 0;
		return { hibernatedCount };
	};
	const describeProjects = () => orderedProjectEntries().map((p, idx) => ({
		position: idx + 1,
		index: idx,
		name: p.name,
		uri: p.uri.toString(),
		host: p.uri.scheme === 'file' ? 'local' : p.uri.authority,
		pinned: navigation.isPinned?.(p.uri) ?? false,
		focused: p.uri.toString() === navigation.focusedProject?.uri.toString(),
		selected: p.uri.toString() === currentProject?.uri.toString(),
		view: navigation.showsSessions(p.uri) ? 'sessions' : 'files',
		tags: projectTags ? [...projectTags.getTagIdsForProject(p.uri)] : [],
	}));
	const syncOrderToCatalog = () => {
		if (navigation.orderedProjects.length > 0) {
			projects.syncProjectOrder?.(navigation.orderedProjects.map(folder => folder.uri));
		}
	};
	const project = (name: string = '.') => {
		const allProjects = orderedProjectEntries();
		const matches = name === '.' ? [currentProject] :
			allProjects.filter(p => p.name === name || p.uri.toString() === name || (p.uri.scheme === 'file' && p.uri.fsPath === name));
		if (matches.length !== 1 || !matches[0]) { throw new Error('Choose a unique project from project list'); }
		return matches[0];
	};
	const select = (uri: URI) => {
		if (navigation.focusedProject && navigation.focusedProject.uri.toString() !== uri.toString()) { navigation.goHome(); }
		navigation.selectProject(uri);
		projects.selectProject(uri);
	};
	const sessionContext = async (entry: IAdeEngineSession, limit?: string, offset?: string) => {
		const page = historyPage(limit, offset);
		const history = await commands.executeCommand<{ messages: { role: string; text: string }[] }>('aexus.agentEngines.history', entry.resource, page.count, page.offset);
		if (!history) { throw new Error('Session history unavailable.'); }
		return group === 'secretary' && verb === 'history' ? history : { ...describeSession(entry), ...history };
	};
	const right = async (focus = true) => {
		const pane = await views.openView<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID, focus);
		if (!pane) { throw new Error('Cannot open ADE sessions'); }
		return pane;
	};
	switch (group) {
		case 'billing':
			if (verb === 'today') { return getAdeDailyBilling(); }
			if (verb === 'session') { return getAdeSessionBilling(required(first, 'session URI')) ?? null; }
			break;
		case 'window': {
			if (verb !== 'blockers') { break; }
			const blockers: string[] = [];
			if (editors.editors.some(e => e.isDirty())) {
				blockers.push('dirty-editor');
			}
			const widgets = accessor.get(IChatWidgetService).getAllWidgets();
			if (widgets.some(w => w.getInput().trim().length > 0 || w.attachmentModel.attachments.length > 0)) {
				blockers.push('chat-draft');
			}
			if (widgets.some(w => w.viewModel?.model.requestInProgress.get() || (w.viewModel?.model.getPendingRequests().length ?? 0) > 0)) {
				blockers.push('chat-in-progress');
			}
			if (await commands.executeCommand<boolean>('_aexus.hasWebviewDraft').catch(() => false)) {
				blockers.push('webview-draft');
			}
			return blockers;
		}
		case 'status': {
			const pane = views.getActiveViewWithId<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID);
			const projectList = describeProjects();
			const selectedInfo = projectList.find(p => p.selected) ?? null;
			const focusedInfo = projectList.find(p => p.focused) ?? null;
			return {
				category: pane?.currentCategory,
				mode: 'ide',
				tab: pane?.currentTab ?? 'hidden',
				rightSidebarTab: pane?.currentTab ?? 'hidden',
				project: currentProject?.uri.toString(),
				projects: projectList.length,
				main: editorResource(editors.activeEditor),
				right: pane?.currentSession?.toString(),
				interruptedCount: interrupted?.getInterruptedSessions().length ?? 0,
				selectedProject: selectedInfo ? {
					name: selectedInfo.name,
					uri: selectedInfo.uri,
					host: selectedInfo.host,
					pinned: selectedInfo.pinned,
					view: selectedInfo.view,
					position: selectedInfo.position,
				} : null,
				focusedProject: focusedInfo ? { name: focusedInfo.name, uri: focusedInfo.uri } : null,
				pinnedProjects: projectList.filter(p => p.pinned).map(p => ({ name: p.name, uri: p.uri, position: p.position })),
				layout: {
					leftSidebar: 'Projects list (single source of truth; project list matches exact visual top-to-bottom order)',
					centerArea: 'Editor pages & tabs (page list/new/switch/move/copy/reorder/order)',
					rightSidebar: 'Sessions panel with tabs: project | all | secretary (status.tab)',
				},
			};
		}
		case 'mode': {
			if (verb !== 'ide' && verb !== 'ade') { throw new Error('Expected ide or ade'); }
			const pane = await right();
			if (verb === 'ade') { pane.showSessions(); } else { pane.showProject(); }
			return 'ide';
		}
		case 'hibernate':
			return runHibernate(verb);
		case 'tab': {
			const allGroups = groupsService?.groups ?? [];
			const visibleGroups = allGroups.filter(isGroupOnCurrentPage);
			const describeOpenTab = (g: IEditorGroup, ed: EditorInput, idx: number) => ({
				title: ed.getName(),
				uri: sessionKey(ed) ?? ed.resource?.toString(),
				pinned: Boolean(g.isSticky?.(ed)),
				active: g.activeEditor === ed && g === groupsService?.activeGroup,
				interrupted: Boolean(interrupted?.isEditorInterrupted(ed)),
				groupId: g.id,
				index: idx,
			});
			const resolveTab = (ref?: string): { readonly group: IEditorGroup; readonly editor: EditorInput } => {
				if (!ref) {
					const activeGroup = groupsService?.activeGroup ?? visibleGroups[0];
					const activeEditor = activeGroup?.activeEditor ?? editors.activeEditor;
					if (!activeGroup || !activeEditor) {
						throw new Error('No active tab');
					}
					return { group: activeGroup, editor: activeEditor };
				}
				const searchIn = (list: readonly IEditorGroup[]) => {
					const exactKey: { group: IEditorGroup; editor: EditorInput }[] = [];
					const exactRes: { group: IEditorGroup; editor: EditorInput }[] = [];
					const byName: { group: IEditorGroup; editor: EditorInput }[] = [];
					for (const g of list) {
						for (const ed of g.editors) {
							if (sessionKey(ed) === ref) { exactKey.push({ group: g, editor: ed }); }
							else if (ed.resource?.toString() === ref) { exactRes.push({ group: g, editor: ed }); }
							else if (ed.getName() === ref) { byName.push({ group: g, editor: ed }); }
						}
					}
					const hits = exactKey.length ? exactKey : exactRes.length ? exactRes : byName;
					if (hits.length > 1) { throw new Error('Ambiguous tab reference. Use the full tab URI from tab list.'); }
					return hits[0];
				};
				const found = searchIn(visibleGroups) ?? searchIn(allGroups);
				if (!found) { throw new Error(`Unknown tab: ${ref}`); }
				return found;
			};
			if (!verb || verb === 'list') {
				if (first && first !== '--all') {
					const pages = await commands.executeCommand<Array<{ name: string; tabs: unknown[] }>>('aexus.pages', 'list').catch(() => undefined);
					const matchedPage = pages?.find(p => p.name === first);
					if (!matchedPage) { throw new Error(`Unknown page: ${first}`); }
					return matchedPage.tabs;
				}
				const targetGroups = first === '--all' ? allGroups : visibleGroups;
				return targetGroups.flatMap(g => g.editors.map((ed, idx) => describeOpenTab(g, ed, idx)));
			}
			if (verb === 'pin' || verb === 'unpin') {
				const { group: targetGroup, editor } = resolveTab(first);
				if (verb === 'pin') {
					targetGroup.stickEditor(editor);
				} else {
					targetGroup.unstickEditor(editor);
				}
				return describeOpenTab(targetGroup, editor, targetGroup.getIndexOfEditor(editor));
			}
			if (verb === 'focus') {
				const { group: targetGroup, editor } = resolveTab(required(first, 'tab URI or title'));
				await targetGroup.openEditor(editor, { pinned: true });
				return describeOpenTab(targetGroup, editor, targetGroup.getIndexOfEditor(editor));
			}
			if (verb === 'close') {
				const rawArgs = args.slice(2);
				const force = rawArgs.includes('--force');
				const ref = rawArgs.find(a => a !== '--force');
				const { group: targetGroup, editor } = resolveTab(ref);
				if (targetGroup.isSticky?.(editor) && !force) {
					throw new Error('Tab is pinned (sticky). Pass --force or run tab unpin first.');
				}
				if (force && targetGroup.isSticky?.(editor)) {
					targetGroup.unstickEditor(editor);
				}
				const closedInfo = {
					title: editor.getName(),
					uri: sessionKey(editor) ?? editor.resource?.toString(),
					closed: true,
				};
				await targetGroup.closeEditor(editor);
				return closedInfo;
			}
			throw new Error('Expected tab list|pin|unpin|focus|close');
		}
		case 'host':
		case 'hosts': {
			const backend = accessor.get(IAdeCloudHostBackendService);
			const formatHosts = (list: readonly { readonly alias: string; readonly name: string; readonly os: string }[]) =>
				list.map((h, idx) => ({ alias: h.alias, name: h.name, os: h.os, position: idx + 1 }));
			if (!verb || verb === 'list') {
				return formatHosts(await backend.listHosts());
			}
			const current = await backend.listHosts();
			const resolveHost = (raw: string) => {
				const trimmed = raw.trim();
				const lower = trimmed.toLowerCase();
				const match = current.find(h => h.id === trimmed || h.alias === trimmed)
					?? current.find(h => h.alias.toLowerCase() === lower || h.name.toLowerCase() === lower);
				if (!match) { throw new Error(`Unknown host: ${raw}`); }
				return match;
			};
			if (verb === 'reorder') {
				const refs = args.slice(2);
				required(refs[0], 'host alias');
				const resolved = refs.map(r => resolveHost(r).id);
				const updated = backend.reorderHosts ? await backend.reorderHosts(resolved) : current;
				return formatHosts(updated);
			}
			if (verb === 'top' || verb === 'bottom') {
				const target = resolveHost(required(first, 'host alias'));
				const rest = current.filter(h => h.id !== target.id).map(h => h.id);
				const nextOrder = verb === 'top' ? [target.id, ...rest] : [...rest, target.id];
				const updated = backend.reorderHosts ? await backend.reorderHosts(nextOrder) : current;
				return formatHosts(updated);
			}
			throw new Error('Unknown hosts command');
		}
		case 'engines': return commands.executeCommand('aexus.agentEngines.list', verb ? project(verb).uri : undefined);
		case 'page':
			if (!['list', 'new', 'switch', 'rename', 'move', 'copy', 'reorder', 'order', 'close', 'project'].includes(verb)) { throw new Error('Unknown page command'); }
			return commands.executeCommand('aexus.pages', verb, verb === 'project' ? project(first).uri.toString() : first, second, undefined, args.slice(2));
		case 'category': {
			const pane = views.getViewWithId<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID);
			const categories = pane?.categories ?? new AdeSessionCategories(accessor.get(IStorageService));
			// The global list is lazy and stops polling while the Secretary or project tab is open.
			const displayed = pane?.currentTab === 'all' && pane.categoryEntries.length ? pane.categoryEntries : undefined;
			const tier = (row: IAdeEngineSession & { tier?: AdeSessionTier }) => row.tier ?? (row.running ? 'running' : 'idle');
			const order = () => categories.order.map(filterName);
			const name = () => required(first, 'category name');
			const custom = () => categories.category(name());
			switch (verb) {
				case 'list': {
					const counts = { all: 0, running: 0, idle: 0 };
					for (const row of displayed ?? await sessionInventory(sessions)) {
						counts.all++;
						counts[tier(row)]++;
					}
					return categories.order.map((item, position) => ({
						name: filterName(item), label: tierDisplayTitle(item), position, fixed: item === 'all',
						builtin: typeof item === 'string', selected: (pane?.currentCategory ?? 'all') === filterName(item),
						count: typeof item === 'string' ? counts[item] : item.keys.length,
					}));
				}
				case 'current': return pane?.currentCategory ?? 'all';
				case 'show': {
					categories.resolve(name());
					const view = await right();
					view.showCategory(name());
					return view.currentCategory;
				}
				case 'order':
					if (args.length > 2) { categories.reorder(args.slice(2)); }
					return order();
				case 'move': {
					const source = categories.resolve(name());
					const target = categories.resolve(required(second, 'target category'));
					if (source === target || (third && third !== 'before' && third !== 'after')) {
						throw new Error('Choose two different categories and before or after.');
					}
					const rest = categories.order.filter(item => item !== source);
					categories.move(source, rest.indexOf(target) + (third === 'after' ? 1 : 0));
					return order();
				}
				case 'rename': return categories.edit(required(second, 'new name'), custom());
				case 'delete':
					if (second !== '--yes') { throw new Error('Category deletion requires --yes'); }
					categories.delete(custom());
					return order();
				case 'clear': {
					if (second !== '--yes') { throw new Error('Clearing membership requires --yes'); }
					const item = custom();
					categories.update(item, 'set', []);
					return item;
				}
				case 'of': {
					const key = required(first, 'session URI');
					return categories.custom.filter(item => item.keys.includes(key)).map(filterName);
				}
				case 'open': {
					if (second !== undefined && second !== '--background') { throw new Error('Expected category open NAME [--background]'); }
					const item = custom();
					const members = new Set(item.keys);
					const inventory = displayed ?? await sessionInventory(sessions);
					const byUri = new Map(inventory.map(row => [row.resource.toString(), row]));
					const targets = new Map<string, IAdeEngineSession>();
					for (const row of inventory) {
						if (!members.delete(row.resource.toString())) { continue; }
						const target = row.taskId && row.parentResource ? byUri.get(row.parentResource.toString()) ?? row : row;
						targets.set(target.resource.toString(), target);
					}
					if (members.size) {
						notifications.warn(adeBi(`${members.size} sessions unavailable`, `${members.size} 个会话暂不可用`));
					}
					return commands.executeCommand('aexus.pages', 'category', item.name, second, [...targets.values()]);
				}
				case 'sessions': {
					const item = categories.resolve(name());
					const remaining = new Set(typeof item === 'string' ? [] : item.keys);
					const rows = [];
					for (const row of displayed ?? await sessionInventory(sessions)) {
						if (typeof item === 'string' ? item === 'all' || item === tier(row) : remaining.delete(row.resource.toString())) {
							rows.push(describe({ ...row, running: tier(row) === 'running' }));
						}
					}
					return [...rows, ...Array.from(remaining, uri => ({ uri, unavailable: true }))];
				}
				case 'add-projects': {
					const item = custom();
					const recent = args.at(-2) === '--recent' ? Number(args.at(-1)) : undefined;
					if (recent !== undefined && (!Number.isSafeInteger(recent) || recent < 1)) {
						throw new Error('Expected --recent followed by a positive count per project.');
					}
					const names = args.slice(3, recent === undefined ? undefined : -2);
					if (!names.length) { throw new Error('Supply at least one project.'); }
					const uris = new Set(names.map(n => project(n).uri.toString()));
					const inventory = displayed ?? await sessionInventory(sessions);
					const keys = [];
					for (const uri of uris) {
						let rows = inventory.filter(row => row.projectUri.toString() === uri);
						if (recent !== undefined) {
							rows = rows.filter(row => !row.provisional && !row.taskId && !row.parentId && !row.parentResource && tier(row) === 'idle')
								.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0)).slice(0, recent);
						}
						keys.push(...rows.map(row => row.resource.toString()));
					}
					categories.update(item, 'add', keys);
					return item;
				}
				case 'create':
				case 'add':
				case 'set':
				case 'remove': {
					const keys = args.slice(3);
					if (verb !== 'create' && !keys.length) { throw new Error('Supply session URIs. Use category clear NAME --yes to empty a category.'); }
					if (keys.length && verb !== 'remove') {
						const known = new Set(pane?.categoryEntries.map(row => row.key));
						if (keys.some(key => !known.has(key))) {
							for (const row of await sessionInventory(sessions)) { known.add(row.resource.toString()); }
						}
						const unknown = keys.find(key => !known.has(key));
						if (unknown !== undefined) { throw new Error('Unknown session URI: ' + unknown); }
					}
					if (verb === 'create') { return categories.edit(name(), undefined, keys); }
					const item = custom();
					categories.update(item, verb, keys);
					return item;
				}
			}
			break;
		}
		case 'panel': {
			if (verb === 'hide') { views.closeView(ADE_ACTIVE_SESSIONS_VIEW_ID); return; }
			const pane = await right(verb !== 'secretary');
			if (verb === 'project') {
				const uri = first ? project(first).uri : undefined;
				if (uri) { select(uri); }
				pane.showProject(uri);
				return pane.currentTab;
			}
			if (verb === 'secretary') {
				if (!await pane.openSecretary(undefined, false, undefined, false)) { throw new Error('Secretary unavailable'); }
				return pane.currentTab;
			}
			if (verb === 'list') { return pane.visibleSessions; }
			if (verb === 'move') {
				if (third && third !== 'after' && third !== 'before') { throw Error('Expected before or after'); }
				pane.moveSession(first, second, third === 'after');
				return pane.visibleSessions;
			}
			if ((verb === 'sessions' || verb === 'all') && (!first || ['running', 'suspended', 'waiting', 'idle', 'history', 'inactive', 'all'].includes(first))) {
				const tab = first === 'running' || first === 'all' ? first : first ? 'idle' : 'all';
				pane.showSessions(tab as AdeSessionFilterTab);
				return;
			}
			if (verb === 'group' && ['status', 'manual'].includes(first)) {
				if (pane.getGroupMode() !== first) { pane.toggleGroupMode(); }
				return pane.getGroupMode();
			}
			break;
		}
		case 'terminal': {
			if (verb !== 'new') { break; }
			const { uri } = project(first);
			await commands.executeCommand('workbench.action.terminal.new', { cwd: uri });
			return uri.toString();
		}
		case 'project': {
			if (verb === 'home') { navigation.goHome(); projects.focusProject?.(); return; }
			if (verb === 'list') {
				return describeProjects();
			}
			if (verb === 'tag') {
				if (!projectTags) { throw new Error('Project tags service unavailable'); }
				const subVerb = first;
				const subArgs = args.slice(3);
				const listTagSummary = () => {
					const allProjects = orderedProjectEntries();
					return projectTags.getAllTags().map(tag => ({
						...tag,
						activeFilter: projectTags.activeFilterTagId === tag.id,
						count: allProjects.filter(p => projectTags.hasTag(p.uri, tag.id)).length,
					}));
				};
				switch (subVerb) {
					case undefined:
					case 'list':
						return listTagSummary();
					case 'add': {
						const p = project(required(subArgs[0], 'project'));
						const tagNames = subArgs.slice(1);
						if (!tagNames.length) { throw new Error('Expected one or more tag names'); }
						projectTags.addTags([p.uri], tagNames);
						return { uri: p.uri.toString(), tags: [...projectTags.getTagIdsForProject(p.uri)] };
					}
					case 'remove': {
						const p = project(required(subArgs[0], 'project'));
						const tagNames = subArgs.slice(1);
						if (!tagNames.length) { throw new Error('Expected one or more tag names'); }
						projectTags.removeTags([p.uri], tagNames);
						return { uri: p.uri.toString(), tags: [...projectTags.getTagIdsForProject(p.uri)] };
					}
					case 'clear': {
						const p = project(required(subArgs[0], 'project'));
						projectTags.clearTags([p.uri]);
						return { uri: p.uri.toString(), tags: [] };
					}
					case 'create': {
						let color: AdeProjectTagColor = 'sky';
						let icon = 'tag';
						const nameParts: string[] = [];
						for (let i = 0; i < subArgs.length; i++) {
							const arg = subArgs[i];
							if (arg === '--color') {
								const nextColor = subArgs[++i];
								if (!nextColor || !isValidProjectTagColor(nextColor)) { throw new Error('Expected a valid tag color (amber|rose|emerald|sky|violet|indigo|teal|slate)'); }
								color = nextColor;
							} else if (arg === '--icon') {
								const nextIcon = subArgs[++i]?.trim();
								if (!nextIcon) { throw new Error('Expected a codicon name after --icon'); }
								icon = nextIcon;
							} else if (arg.startsWith('--')) {
								throw new Error(`Unknown project tag flag: ${arg}`);
							} else {
								nameParts.push(arg);
							}
						}
						const tagName = nameParts.join(' ').trim();
						if (!tagName) { throw new Error('Expected a tag name'); }
						return projectTags.createCustomTag(tagName, color, icon);
					}
					case 'delete': {
						const tagRef = required(subArgs[0], 'tag');
						const deleted = projectTags.deleteCustomTag(tagRef);
						return { deleted, tags: listTagSummary() };
					}
					case 'filter': {
						const raw = subArgs[0];
						if (raw === '--clear') {
							projectTags.setActiveFilterTag(undefined);
						} else if (raw !== undefined) {
							projectTags.setActiveFilterTag(raw);
						}
						const activeFilter = projectTags.activeFilterTagId ?? null;
						const allProjects = describeProjects();
						return {
							activeFilter,
							projects: activeFilter ? allProjects.filter(p => p.tags.includes(activeFilter)) : allProjects,
						};
					}
					default:
						throw new Error('Unknown project tag command (use list|add|remove|clear|create|delete|filter)');
				}
			}
			if (verb === 'pin' || verb === 'unpin') {
				const rawTargets = args.slice(2);
				if (!rawTargets.length) { throw new Error('Missing project'); }
				const uris = rawTargets.map(item => project(item).uri);
				if (verb === 'pin') {
					navigation.pinProjects(uris);
				} else {
					navigation.unpinProjects(uris);
				}
				syncOrderToCatalog();
				return {
					action: verb,
					targets: uris.map(u => u.toString()),
					projects: describeProjects(),
				};
			}
			if (verb === 'reorder') {
				const rawTargets = args.slice(2);
				if (!rawTargets.length) { throw new Error('Supply one or more projects in desired top-to-bottom order.'); }
				const uris = rawTargets.map(item => project(item).uri);
				const hadUnpinnedBeforePinned = uris.some((uri, idx) =>
					!navigation.isPinned(uri) && uris.slice(idx + 1).some(later => navigation.isPinned(later)));
				navigation.reorderProjects(uris);
				syncOrderToCatalog();
				const next = describeProjects();
				return {
					projects: next,
					...(hadUnpinnedBeforePinned
						? { note: 'Pinned projects stay above unpinned projects in the left sidebar. Use project pin/unpin to change pin state.' }
						: {}),
				};
			}
			if (verb === 'top' || verb === 'bottom') {
				const rawArgs = args.slice(2);
				const shouldPin = verb === 'top' && rawArgs.includes('--pin');
				const targetArg = rawArgs.find(arg => arg !== '--pin');
				const p = project(required(targetArg, 'project'));
				if (shouldPin && !navigation.isPinned(p.uri)) {
					navigation.pinProjects([p.uri]);
				}
				if (verb === 'top') {
					navigation.moveProjectsToTop([p.uri]);
				} else {
					navigation.moveProjectsToBottom([p.uri]);
				}
				syncOrderToCatalog();
				const next = describeProjects();
				const entry = next.find(item => item.uri === p.uri.toString());
				const pinnedCount = next.filter(item => item.pinned).length;
				const note = verb === 'top' && !entry?.pinned && pinnedCount > 0
					? `Moved to the top of unpinned projects (position ${entry?.position ?? pinnedCount + 1}). ${pinnedCount} pinned project(s) stay above unpinned projects; use 'project pin' or 'project top PROJECT --pin' to place at position 1.`
					: undefined;
				return {
					moved: p.uri.toString(),
					pinned: !!entry?.pinned,
					position: entry?.position,
					...(note ? { note } : {}),
					projects: next,
				};
			}
			required(first, 'project');
			if (verb === 'add') {
				const uri = first.startsWith('/') ? URI.file(first) : URI.parse(first, true);
				if (!['file', 'aexus-ssh'].includes(uri.scheme)) { throw new Error('Expected absolute path or SSH project URI'); }
				await commands.executeCommand(ADE_ADD_PROJECT_FOLDER_COMMAND_ID, uri);
				return uri.toString();
			}
			const p = project(first);
			if (verb === 'icon') {
				const storage = accessor.get(IStorageService);
				if (second === '--reset') { await factory.invokeFunction(setProjectIcon, p.uri); }
				else if (second !== undefined) {
					if (!isAbsolute(second)) { throw new Error('Expected an absolute local image path or --reset'); }
					await factory.invokeFunction(setProjectIcon, p.uri, URI.file(second));
				}
				return { uri: p.uri.toString(), custom: !!getProjectIcon(storage, p.uri) };
			}
			if (verb === 'view') {
				if (second !== 'files' && second !== 'sessions') { throw Error('Expected files or sessions'); }
				navigation.setShowSessions(p.uri, second === 'sessions');
				return second;
			}
			if (verb === 'focus') { navigation.enterProject(p.uri); projects.focusProject?.(p.uri); }
			else if (verb === 'select') { select(p.uri); }
			else if (verb === 'rename') { await commands.executeCommand(ADE_RENAME_PROJECT_COMMAND_ID, p.uri, required(second, 'name')); }
			else if (verb === 'move') {
				const targetSpec = required(second, 'target project, top, bottom, or 1-based position');
				let note: string | undefined;
				if (targetSpec === 'top' || targetSpec === 'bottom') {
					if (targetSpec === 'top') {
						navigation.moveProjectsToTop([p.uri]);
					} else {
						navigation.moveProjectsToBottom([p.uri]);
					}
					syncOrderToCatalog();
					const next = describeProjects();
					const entry = next.find(item => item.uri === p.uri.toString());
					const pinnedCount = next.filter(item => item.pinned).length;
					if (targetSpec === 'top' && !entry?.pinned && pinnedCount > 0) {
						note = `Moved to the top of unpinned projects (position ${entry?.position ?? pinnedCount + 1}). Pinned projects stay above unpinned projects; use 'project pin' to place at position 1.`;
					}
					return { moved: p.uri.toString(), pinned: !!entry?.pinned, position: entry?.position, ...(note ? { note } : {}), projects: next };
				}
				if (/^\d+$/.test(targetSpec) && third === undefined) {
					const desiredPos = Number(targetSpec);
					if (!Number.isSafeInteger(desiredPos) || desiredPos < 1) {
						throw new Error('Expected a 1-based position >= 1');
					}
					const current = orderedProjectEntries().filter(item => item.uri.toString() !== p.uri.toString());
					const insertAt = Math.min(desiredPos - 1, current.length);
					const target = current[insertAt];
					navigation.moveProjects([p.uri], target?.uri, false);
					syncOrderToCatalog();
					const next = describeProjects();
					const entry = next.find(item => item.uri === p.uri.toString());
					if (entry && entry.position !== Math.min(desiredPos, next.length)) {
						note = `Placed at position ${entry.position} because pinned projects stay above unpinned projects. Use project pin/unpin to move across the pinned boundary.`;
					}
					return { moved: p.uri.toString(), pinned: !!entry?.pinned, position: entry?.position, ...(note ? { note } : {}), projects: next };
				}
				if (third !== undefined && third !== 'before' && third !== 'after') {
					throw new Error('Expected before or after');
				}
				const targetProject = project(targetSpec);
				const after = third === 'after';
				const crossBoundary = navigation.isPinned(p.uri) !== navigation.isPinned(targetProject.uri);
				navigation.moveProjects([p.uri], targetProject.uri, after);
				syncOrderToCatalog();
				const next = describeProjects();
				const entry = next.find(item => item.uri === p.uri.toString());
				if (crossBoundary) {
					note = `Pinned projects stay above unpinned projects. '${p.name}' (${entry?.pinned ? 'pinned' : 'unpinned'}) was placed at position ${entry?.position}; use project pin/unpin to move across the pinned boundary.`;
				}
				return { moved: p.uri.toString(), pinned: !!entry?.pinned, position: entry?.position, ...(note ? { note } : {}), projects: next };
			}
			else if (verb === 'expand' || verb === 'collapse') {
				await views.getActiveViewWithId<ExplorerView>(VIEW_ID)?.setProjectExpanded(p.uri, verb === 'expand');
				await projects.setFolderCollapsed?.(p.uri, verb === 'collapse');
			}
			else if (verb === 'remove') { await commands.executeCommand(ADE_REMOVE_PROJECT_COMMAND_ID, p.uri, { skipConfirm: true }); }
			else { break; }
			return p.uri.toString();
		}
		case 'secretary': {
			const current = accessor.get(IStorageService).get('aexus.ade.secretary.engine', StorageScope.PROFILE);
			const entries = await sessions.secretaries();
			if (verb === 'list') { return entries.map(s => ({ ...describe(s), current: s.current })); }
			const paged = verb === 'context' || verb === 'history';
			const implicit = (verb === 'send' && second === undefined) || (paged && first !== undefined && /^-?\d+$/.test(first));
			const target = implicit ? undefined : first;
			const byUri = verb === 'rename' || verb === 'resume' || ((verb === 'send' || verb === 'context') && target?.includes(':'));
			const selected = byUri ? entries.find(s => s.resource.toString() === target) : undefined;
			if (byUri && !selected) { throw Error('Choose a conversation from secretary list'); }
			if (verb === 'rename' && selected) {
				const label = required(second, 'title').trim();
				const result = await sessions.rename(selected, label);
				return describe({ ...selected, label, titlePending: result === 'pending' });
			}
			const engine = selected?.engineId ?? (target ? 'aexus-' + normalizeAdeEngineId(normalizeAdeShortEngineId(target)) : undefined)
				?? current ?? entries.find(s => s.current)?.engineId ?? 'aexus-codex';
			if (paged || verb === 'status' || verb === 'stop') {
				const session = selected ?? entries.find(s => s.engineId === engine && s.current);
				if (verb === 'status') {
					return { ok: true, active: !!session, running: !!session?.running, busy: !!(session?.running || session?.waiting),
						engineId: engine, resource: session?.resource.toString(), label: session?.label, current: !!session?.current };
				}
				if (!session) { throw Error('No current secretary conversation for this engine'); }
				if (paged) { return implicit ? sessionContext(session, first, second) : sessionContext(session, second, third); }
				await chat.cancelCurrentRequestForSession(session.resource, 'ade-cli');
				return sessions.stop?.(session);
			}
			if (!['new', 'open', 'ask', 'send', 'resume'].includes(verb)) { break; }
			const message = verb === 'ask' || verb === 'send' ? required(implicit ? first : second, 'message') : undefined;
			const entry = verb === 'send' && selected ? selected
				: await (await right(false)).openSecretary(engine, verb === 'new', verb === 'resume' ? first : undefined, false);
			if (!entry) { throw new Error('Secretary unavailable'); }
			return message ? send(chat, entry.resource, message, wait) : describeSession(entry);
		}
		case 'session': {
			const storage = accessor.get(IStorageService);
			const identity = accessor.get(IUriIdentityService);
			if (verb === 'hibernate') {
				return runHibernate(first);
			}
			if (verb === 'ack') {
				const ref = required(first, 'session URI or --all');
				if (ref === '--all') {
					const acknowledged = interrupted?.acknowledgeAll() ?? 0;
					return { acknowledged, remaining: interrupted?.getInterruptedSessions().length ?? 0 };
				}
				const acknowledged = interrupted?.acknowledge(ref) ?? false;
				return { uri: ref, acknowledged, remaining: interrupted?.getInterruptedSessions().length ?? 0 };
			}
			if (verb === 'interrupted') {
				const rawEntries = interrupted?.getInterruptedSessions() ?? [];
				const pages = await commands.executeCommand<Array<{ name: string; tabs: Array<{ uri?: string }> }>>('aexus.pages', 'list').catch(() => undefined);
				const pageByUri = new Map<string, string>();
				for (const p of pages ?? []) {
					for (const t of p.tabs) {
						if (t.uri) { pageByUri.set(t.uri, p.name); }
					}
				}
				const openUris = new Set(editors.editors.map(e => editorResource(e)).filter((u): u is string => Boolean(u)));
				let rows = rawEntries.map(entry => ({
					uri: entry.key,
					nativeId: entry.nativeId,
					engine: entry.engineId?.replace(/^aexus-/, ''),
					label: entry.label,
					host: entry.host,
					project: entry.projectUri,
					page: pageByUri.get(entry.key) ?? null,
					openInTab: openUris.has(entry.key) || pageByUri.has(entry.key),
					detectedAt: entry.detectedAt,
					source: entry.source,
				}));
				if (first) {
					const target = project(first).uri;
					rows = rows.filter(r => r.project ? identity.extUri.isEqual(URI.parse(r.project), target) : false);
				}
				return rows;
			}
			if (verb === 'refresh' || verb === 'importable') {
				const uri = first && project(first).uri;
				if (!uri || uri.scheme === 'file') { await sessions.fastLocalScan?.(); }
				const hosts = new Set((uri ? [uri] : projects.projects.map(p => p.uri))
					.filter(p => p.scheme === 'aexus-ssh').map(p => p.authority));
				const failed: string[] = [];
				for (const host of hosts) {
					const result = await sessions.fastScanHost?.(host);
					if (!result?.ok) { failed.push(host); }
				}
				if (failed.length) { throw new Error('Could not refresh SSH hosts: ' + failed.join(', ') + '. Use session list for cached results.'); }
			}
			if (['all', 'idle', 'active', 'running', 'suspended', 'waiting', 'workers', 'info'].includes(verb)) {
				const snapshot = await sessions.getLiveStatus?.();
				if (!snapshot && verb !== 'info') { throw new Error('Live session status is unavailable.'); }
				const running = snapshot?.runningSessions ?? [];
				const waiting = snapshot?.waitingSessions ?? [];
				const active = [...running, ...waiting];
				if (verb === 'info') {
					const match = active.find(s => s.resource.toString() === first);
					if (match) { return describeSession(match); }
					const workers = active.filter(s => s.parentId && s.nativeId === first);
					if (workers.length === 1) { return describeSession(workers[0]); }
				} else if (verb === 'workers') {
					const owner = required(first, 'parent URI or native ID');
					return active.filter(s => s.parentResource?.toString() === owner || s.parentId === owner).map(describeSession);
				} else {
					let rows = verb === 'active' ? active : verb === 'running' ? running : waiting;
					if (verb === 'all' || verb === 'idle') {
						rows = (await sessionInventory(sessions, active)).filter(s => verb === 'all' || !s.running);
					}
					rows = [...rows].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
					if (!first) { return rows.map(describeSession); }
					const matches = rows.filter(s => s.projectUri.toString() === first || s.projectUri.fsPath === first
						|| s.projectUri.path.split('/').pop() === first);
					if (new Set(matches.map(s => s.projectUri.toString())).size > 1) { throw new Error('Use a full project URI.'); }
					if (matches.length) { return matches.map(describeSession); }
					const target = project(first).uri;
					return rows.filter(s => identity.extUri.isEqual(s.projectUri, target)).map(describeSession);
				}
			}
			const deliver = async (target: IAdeEngineSession, message: string) => {
				if (target.engineId === 'aexus-codex' && target.externalTurn && (target.running || target.waiting)) {
					const queued = await commands.executeCommand('aexus.agentEngines.codexQueue', target.resource, required(message, 'message'));
					return { uri: target.resource.toString(), status: 'queued', queued };
				}
				return send(chat, target.resource, message, wait);
			};
			const all = await sessions.catalog();
			if (verb === 'inactive') { return all.filter(s => !s.running && !s.waiting).map(describeSession); }
			if (verb === 'list' || verb === 'refresh') {
				const target = first ? project(first).uri : undefined;
				return all.filter(s => !target || identity.extUri.isEqual(s.projectUri, target)).map(describeSession);
			}
			const find = (id: string, catalog: readonly IAdeEngineSession[] = all) => {
				const entry = catalog.find(s => s.resource.toString() === id);
				if (entry) { return entry; }
				const matches = catalog.filter(s => id && s.nativeId === id);
				if (matches.length > 1) { throw new Error('Ambiguous native ID. Use a full session URI.'); }
				if (!matches.length) { throw new Error('Unknown session. Use session refresh PROJECT or session list.'); }
				return matches[0];
			};
			const findWithSecretaries = async (id: string) => all.find(s => s.resource.toString() === id)
				?? find(id, [...all, ...(await sessions.secretaries?.() ?? [])]);
			const selection = new AdeSessionSelection(storage);
			const folders = new Set(projects.projects.map(p => identity.extUri.getComparisonKey(p.uri)));
			const selected = () => selection.forExplorer(all, uri => navigation.showsSessions(uri)).filter(s => folders.has(identity.extUri.getComparisonKey(s.projectUri)));
			const include = async (entry: IAdeEngineSession, parent?: IAdeEngineSession) => {
				const folder = projects.projects.find(p => identity.extUri.isEqual(p.uri, entry.projectUri)) ?? projects.registerProject(entry.projectUri);
				if (!navigation.showsSessions(folder.uri)) { navigation.setShowSessions(folder.uri, true); }
				selection.add(parent ? [entry, parent] : [entry]);
				if (folder.collapsed) { await projects.setFolderCollapsed?.(folder.uri, false); }
			};
			if (verb === 'importable') {
				const target = first ? project(first).uri : undefined;
				const visible = new Set(selected());
				return all.filter(s => !visible.has(s) && (!target || identity.extUri.isEqual(s.projectUri, target))).map(describeSession);
			}
			if (verb === 'attach' && sessions.attach) {
				const { uri } = project(required(first, 'project'));
				const parent = fourth === undefined ? undefined : find(fourth);
				if (parent && !identity.extUri.isEqual(parent.projectUri, uri)) {
					throw new Error('The parent session belongs to a different project.');
				}
				const attached = await sessions.attach(required(second, 'engine'), required(third, 'native id'), uri, { bindProject: true, includeSubagents: true });
				if (!identity.extUri.isEqual(attached.projectUri, uri)) {
					throw new Error('The attached session belongs to a different project.');
				}
				if (parent) {
					const key = attached.resource.toString();
					const target = parent.resource.toString();
					const preflight = new AdeSessionTree([parent, attached], storage, identity);
					if (!preflight.canMove(key, target)) { throw new Error('Cannot attach a session inside its own subtree.'); }
					await include(attached, parent);
					// Another attach may have completed while the project was expanding.
					const tree = new AdeSessionTree([...selected(), parent, attached], storage, identity);
					tree.move(key, target, 'inside');
					return describePosition(tree.get(key));
				}
				await include(attached);
				return describe(attached);
			}
			if (verb === 'create' || verb === 'create-child') {
				const parent = verb === 'create-child' ? find(required(first, 'parent session URI')) : undefined;
				const uri = parent?.projectUri ?? project(required(first, 'project')).uri;
				const engine = normalizeAdeEngineId(normalizeAdeShortEngineId(required(second, 'engine')));
				const created = await sessions.create(engine, uri);
				await include(created, parent);
				const result = third ? await sessions.rename(created, third) : undefined;
				const entry = { ...created, label: third?.trim() || created.label, titlePending: result === 'pending' };
				if (parent) {
					const tree = new AdeSessionTree([...selected(), parent, entry], storage, identity);
					tree.move(created.resource.toString(), parent.resource.toString(), 'inside');
					return describePosition(tree.get(created.resource.toString()));
				}
				return describe(entry);
			}
			if (verb === 'tree' || verb === 'children' || verb === 'parent') {
				const visible = selected();
				const tree = new AdeSessionTree(visible, storage, identity);
				if (verb === 'tree') {
					const target = first && first !== '--nested' ? project(first).uri : undefined;
					const nestedOnly = first === '--nested' || second === '--nested';
					return tree.rows(target).filter(({ node }) => !nestedOnly || node.parent || node.children.length)
						.map(({ node, depth }) => describePosition(node, depth));
				}
				const target = await findWithSecretaries(first);
				const node = !target.secretary && visible.includes(target) ? tree.get(target.resource.toString()) : undefined;
				if (verb === 'children') {
					if (!node) { return []; }
					return second === '--all' ? tree.rows(node).map(({ node, depth }) => describePosition(node, depth))
						: node.children.map(child => describePosition(child));
				}
				const result = node?.parent
					? { ...describePosition(node), hasParent: true, parent: describePosition(node.parent) }
					: { ...describe(target), visualParent: null, hasParent: false, parent: null };
				if (second !== '--all') { return result; }
				const ancestors = [];
				for (let parent = node?.parent; parent; parent = parent.parent) { ancestors.push(describePosition(parent)); }
				return { ...result, ancestors };
			}
			if (verb === 'remove') {
				const ids = args.slice(2).filter(id => id !== '--subtree');
				required(ids[0], 'session URI');
				const targets = ids.map(id => find(id));
				// Migrate existing selections before removing their last project member.
				const visible = selected();
				const tree = args.includes('--subtree') ? new AdeSessionTree(visible, storage, identity) : undefined;
				const removed = new Map<string, IAdeEngineSession>();
				for (const target of targets) {
					const key = target.resource.toString();
					if (removed.has(key)) { continue; }
					removed.set(key, target);
					if (tree && visible.includes(target)) {
						for (const { node } of tree.rows(tree.get(key))) { removed.set(node.key, node.session); }
					}
				}
				for (const session of removed.values()) { selection.remove(session.resource, true); }
				return !tree && targets.length === 1 ? describeSession(targets[0]) : [...removed.values()].map(describeSession);
			}
			const entry = find(first);
			const key = entry.resource.toString();
			switch (verb) {
				case 'nest':
				case 'unnest':
				case 'move': {
					const destination = verb === 'unnest' ? undefined : find(required(second, 'target session URI'));
					let placement: SessionPlacement = 'inside';
					if (verb === 'move') {
						if (third !== 'before' && third !== 'after') { throw new Error('Expected before or after'); }
						placement = third;
					}
					const nodes = selected();
					nodes.push(entry);
					if (destination) { nodes.push(destination); }
					const tree = new AdeSessionTree(nodes, storage, identity);
					tree.move(key, destination?.resource.toString(), placement);
					await include(entry, destination);
					return describePos(tree.get(key));
				}
				case 'expand':
				case 'collapse': {
					const tree = new AdeSessionTree(selected(), storage, identity);
					tree.setCollapsed(key, verb === 'collapse');
					return describePos(tree.get(key));
				}
				case 'import':
					if (second && !identity.extUri.isEqual(project(second).uri, entry.projectUri)) {
						throw new Error('This session belongs to a different project.');
					}
					await include(entry);
					return describeSession(entry);
				case 'pin':
				case 'unpin':
					(await right()).setPinned(key, verb === 'pin');
					return key;
				case 'open':
					// Keep accepting the former 'right' argument from existing scripts.
					if (second && second !== 'main' && second !== 'right') { throw new Error('Expected main'); }
					select(entry.projectUri);
					await openAgentSessionInEditor(factory, editors, entry, sessions);
					if (editorResource(editors.activeEditor) !== key && !editors.editors.some(editor => editorResource(editor) === key)) {
						throw new Error(`No editor opened for session ${key}.`);
					}
					return describeSession(entry);
				case 'quota': return commands.executeCommand('aexus.agentEngines.planQuota', entry.resource, second === '--refresh');
				case 'info': return describeSession(entry);
				case 'context':
				case 'history': return sessionContext(entry, second, third);
				case 'share-id': {
					const destination = find(second);
					if (entry === destination) { throw new Error('Choose two different sessions'); }
					const reference = JSON.stringify({ uri: key, nativeId: entry.nativeId, engine: entry.engineId, host: describeSession(entry).host });
					return deliver(destination, [third, reference].filter(Boolean).join('\n'));
				}
				case 'rename': {
					const label = required(second, 'title').trim();
					const result = await sessions.rename(entry, label);
					return describeSession({ ...entry, label, titlePending: result === 'pending' });
				}
				case 'queue': return commands.executeCommand('aexus.agentEngines.codexQueue', entry.resource);
				case 'enqueue': return commands.executeCommand('aexus.agentEngines.codexQueue', entry.resource, required(second, 'message'));
				case 'send': return deliver(entry, second);
				case 'relay': {
					const destination = find(second);
					if (entry === destination) { throw new Error('Choose two different sessions'); }
					const history = third ? undefined : await sessions.getHistory?.(entry.resource);
					const message = third ?? (history?.messages as { role: string; text: string }[] | undefined)?.findLast(m => m.role === 'assistant')?.text;
					return deliver(destination, required(message, 'assistant reply'));
				}
				case 'stop':
					await chat.cancelCurrentRequestForSession(entry.resource, 'ade-cli');
					await sessions.stop?.(entry);
					return key;
				case 'delete':
					if (second !== '--yes') { throw new Error('Deletion requires --yes'); }
					await sessions.delete(entry);
					selection.remove(entry.resource);
					AdeSessionTree.purgeDeleted(key, storage);
					return key;
			}
		}
	}
	throw new Error('Unknown ADE command. Run help.');
});
