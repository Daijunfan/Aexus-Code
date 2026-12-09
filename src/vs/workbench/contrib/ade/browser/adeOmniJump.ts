/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { formatProjectDisplayPath, IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { IWorkbenchModeService } from '../../../services/workbenchMode/common/workbenchMode.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { AdeAgentStatus, formatLevelLabel, IAdeAgent, IAdeEditorService, IAdeProjectsService } from '../common/ade.js';

export const AEXUS_OMNI_JUMP_COMMAND_ID = 'aexus.omniJump';
export const AEXUS_NEXT_PENDING_SESSION_COMMAND_ID = 'aexus.nextPendingSession';
export const AEXUS_TOGGLE_COMPLETION_CHIME_COMMAND_ID = 'aexus.ade.toggleCompletionChime';
export const AEXUS_COMPLETION_CHIME_CONFIG_KEY = 'aexus.ade.completionChime';

interface IOmniJumpItem extends IQuickPickItem {
	readonly kind: 'agent' | 'page' | 'host' | 'folder' | 'terminal' | 'editor';
	readonly run: (side: boolean) => Promise<void> | void;
}

let cachedHosts: readonly IAdeCloudHost[] = [];
let cachedHostsAt = 0;

async function getCachedCloudHosts(cloudHosts: IAdeCloudHostBackendService | undefined): Promise<readonly IAdeCloudHost[]> {
	if (!cloudHosts) {
		return [];
	}
	const now = Date.now();
	if (now - cachedHostsAt < 15_000 && cachedHosts.length > 0) {
		return cachedHosts;
	}
	try {
		cachedHosts = await cloudHosts.listHosts();
		cachedHostsAt = Date.now();
	} catch {
		// Keep previous cache on error
	}
	return cachedHosts;
}

function buildOmniJumpItems(
	query: string,
	projects: IAdeProjectsService | undefined,
	editors: IAdeEditorService | undefined,
	editorService: IEditorService,
	workspaceContext: IWorkspaceContextService,
	terminalService: ITerminalService | undefined,
	hosts: readonly IAdeCloudHost[],
): (IOmniJumpItem | IQuickPickSeparator)[] {
	const trimmed = query.trim();
	const prefix = trimmed[0];
	const hasExplicitPrefix = prefix === '@' || prefix === '#' || prefix === '$' || prefix === '~' || prefix === '>' || prefix === '/';
	const items: (IOmniJumpItem | IQuickPickSeparator)[] = [];

	const addSection = (label: string, sectionItems: IOmniJumpItem[]) => {
		if (sectionItems.length === 0) {
			return;
		}
		items.push({ type: 'separator', label });
		items.push(...sectionItems);
	};

	// @ Agents
	if ((!hasExplicitPrefix || prefix === '@') && projects && editors) {
		const agentItems: IOmniJumpItem[] = projects.agents.map(agent => {
			const page = projects.getProjectPage(agent.projectId);
			const statusTag = agent.status === 'pending' ? '$(bell-dot) ' : agent.status === 'working' ? '$(loading~spin) ' : '';
			return {
				kind: 'agent',
				label: `@${agent.label}`,
				description: `${statusTag}${formatLevelLabel(agent.level)}${page ? ` · ${page.name}` : ''}`,
				detail: agent.roleSummary || undefined,
				iconClass: ThemeIcon.asClassName(Codicon.robot),
				run: side => editors.openAgent(agent.id, { projectId: agent.projectId, side }),
			};
		});
		addSection(localize('omniJumpAgents', "@ Agents"), agentItems);
	}

	// # Project Pages / Whiteboards
	if ((!hasExplicitPrefix || prefix === '#') && projects && editors) {
		const pageItems: IOmniJumpItem[] = projects.projectPages.map(page => ({
			kind: 'page',
			label: `#${page.name}`,
			description: formatProjectDisplayPath(page.folderUri),
			iconClass: ThemeIcon.asClassName(Codicon.typeHierarchySub),
			run: side => editors.openProjectPage(page.projectId, { side }),
		}));
		addSection(localize('omniJumpPages', "# Canvases & Whiteboards"), pageItems);
	}

	// $ Cloud Hosts
	if ((!hasExplicitPrefix || prefix === '$') && hosts.length > 0 && editors?.openCloudHosts) {
		const hostItems: IOmniJumpItem[] = hosts.map(host => ({
			kind: 'host',
			label: `$${host.name || host.alias}`,
			description: `${host.user ? `${host.user}@` : ''}${host.hostName}:${host.port}`,
			iconClass: ThemeIcon.asClassName(Codicon.remote),
			run: side => editors.openCloudHosts!(host.alias, { side }),
		}));
		addSection(localize('omniJumpHosts', "$ Cloud Hosts"), hostItems);
	}

	// ~ Workspace Folders / Worktrees
	if (!hasExplicitPrefix || prefix === '~') {
		const seen = new Set<string>();
		const folderItems: IOmniJumpItem[] = [];
		const pushFolder = (name: string, uri: URI) => {
			const key = uri.toString();
			if (seen.has(key)) {
				return;
			}
			seen.add(key);
			folderItems.push({
				kind: 'folder',
				label: `~${name}`,
				description: formatProjectDisplayPath(uri),
				iconClass: ThemeIcon.asClassName(uri.scheme === 'file' ? Codicon.folder : Codicon.remote),
				run: () => {
					projects?.selectProject(uri);
					const pages = projects?.getProjectPagesForFolder(uri) ?? [];
					if (pages[0] && editors) {
						void editors.openProjectPage(pages[0].projectId);
					}
				},
			});
		};
		for (const proj of projects?.projects ?? []) {
			pushFolder(proj.name, proj.uri);
		}
		for (const wf of workspaceContext.getWorkspace().folders) {
			pushFolder(wf.name, wf.uri);
		}
		addSection(localize('omniJumpWorktrees', "~ Workspaces & Worktrees"), folderItems);
	}

	// > Terminals
	if ((!hasExplicitPrefix || prefix === '>') && terminalService) {
		const termItems: IOmniJumpItem[] = terminalService.instances.map(inst => ({
			kind: 'terminal',
			label: `>${inst.title || localize('omniJumpTerminalDefault', "Terminal")}`,
			description: inst.shellLaunchConfig.cwd ? String(inst.shellLaunchConfig.cwd) : undefined,
			iconClass: ThemeIcon.asClassName(Codicon.terminal),
			run: async () => {
				terminalService.setActiveInstance(inst);
				await terminalService.revealActiveTerminal();
			},
		}));
		addSection(localize('omniJumpTerminals', "> Terminals"), termItems);
	}

	// / Open Files & Editors
	if (!hasExplicitPrefix || prefix === '/') {
		const seenUris = new Set<string>();
		const fileItems: IOmniJumpItem[] = [];
		for (const editor of editorService.editors) {
			const resource = editor.resource;
			if (!resource || seenUris.has(resource.toString())) {
				continue;
			}
			seenUris.add(resource.toString());
			fileItems.push({
				kind: 'editor',
				label: `/${editor.getName()}`,
				description: editor.getDescription() || formatProjectDisplayPath(resource),
				iconClass: ThemeIcon.asClassName(Codicon.file),
				run: async side => {
					await editorService.openEditor({ resource, options: { pinned: true } }, side ? SIDE_GROUP : undefined);
				},
			});
		}
		addSection(localize('omniJumpFiles', "/ Open Files"), fileItems);
	}

	return items;
}

registerAction2(class AdeOmniJumpAction extends Action2 {
	constructor() {
		super({
			id: AEXUS_OMNI_JUMP_COMMAND_ID,
			title: localize2('aexusOmniJumpTitle', "Aexus: Omni-Jump (@agents, #canvases, $hosts, ~worktrees, >terminals, /files)"),
			category: localize2('aexusCategory', "Aexus"),
			f1: true,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyJ,
				weight: KeybindingWeight.WorkbenchContrib,
			},
		});
	}

	run(accessor: ServicesAccessor): void {
		const quickInputService = accessor.get(IQuickInputService);
		const editorService = accessor.get(IEditorService);
		const workspaceContext = accessor.get(IWorkspaceContextService);
		let projects: IAdeProjectsService | undefined;
		let editors: IAdeEditorService | undefined;
		let cloudHosts: IAdeCloudHostBackendService | undefined;
		let terminalService: ITerminalService | undefined;
		try { projects = accessor.get(IAdeProjectsService); } catch { /* optional */ }
		try { editors = accessor.get(IAdeEditorService); } catch { /* optional */ }
		try { cloudHosts = accessor.get(IAdeCloudHostBackendService); } catch { /* optional */ }
		try { terminalService = accessor.get(ITerminalService); } catch { /* optional */ }

		const disposables = new DisposableStore();
		const picker = disposables.add(quickInputService.createQuickPick<IOmniJumpItem>({ useSeparators: true }));
		picker.placeholder = localize('omniJumpPlaceholder', "Jump to @agent, #canvas, $host, ~worktree, >terminal, /file (Enter: open · Alt+Enter: side split)");
		picker.matchOnDescription = true;
		picker.matchOnDetail = true;

		let hosts: readonly IAdeCloudHost[] = cachedHosts;
		const refreshItems = () => {
			picker.items = buildOmniJumpItems(picker.value, projects, editors, editorService, workspaceContext, terminalService, hosts);
		};

		refreshItems();
		void getCachedCloudHosts(cloudHosts).then(loaded => {
			hosts = loaded;
			if (!disposables.isDisposed) {
				refreshItems();
			}
		});

		disposables.add(picker.onDidChangeValue(() => refreshItems()));
		disposables.add(picker.onDidAccept(() => {
			const picked = picker.selectedItems[0];
			const side = Boolean(picker.keyMods.alt);
			picker.hide();
			if (picked) {
				void picked.run(side);
			}
		}));
		disposables.add(picker.onDidHide(() => disposables.dispose()));
		picker.show();
	}
});

let lastPendingCursorIndex = 0;

registerAction2(class AdeNextPendingSessionAction extends Action2 {
	constructor() {
		super({
			id: AEXUS_NEXT_PENDING_SESSION_COMMAND_ID,
			title: localize2('aexusNextPendingSessionTitle', "Aexus: Jump to Next Pending / Completed Session"),
			category: localize2('aexusCategory', "Aexus"),
			f1: true,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyU,
				weight: KeybindingWeight.WorkbenchContrib,
			},
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const projects = accessor.get(IAdeProjectsService);
		const editors = accessor.get(IAdeEditorService);
		const modes = accessor.get(IWorkbenchModeService);
		const notifications = accessor.get(INotificationService);

		const candidates: IAdeAgent[] = [
			...projects.agents.filter(a => a.status === 'pending'),
			...projects.agents.filter(a => a.status !== 'pending' && a.unread),
		];
		if (candidates.length === 0) {
			lastPendingCursorIndex = 0;
			notifications.status(
				`$(check) ${localize('omniJumpNoPending', "All agent sessions are up to date")}`,
				{ hideAfter: 2000 },
			);
			return;
		}
		const idx = ((lastPendingCursorIndex % candidates.length) + candidates.length) % candidates.length;
		const target = candidates[idx];
		// Pending items stay in the list after markRead(), so advance cursor only for them;
		// unread-only items drop out of candidates, so keeping idx lands on the next unread item.
		if (target.status === 'pending') {
			lastPendingCursorIndex = (idx + 1) % candidates.length;
		} else {
			lastPendingCursorIndex = idx;
		}
		if (modes.mode !== 'ade') {
			modes.setMode('ade');
			await modes.whenModeTransitionIdle?.();
			if (String(modes.mode) !== 'ade') {
				return;
			}
		}
		projects.markRead(target.id, target.projectId);
		await editors.openAgent(target.id, { projectId: target.projectId });
	}
});

registerAction2(class ToggleAdeCompletionChimeAction extends Action2 {
	constructor() {
		super({
			id: AEXUS_TOGGLE_COMPLETION_CHIME_COMMAND_ID,
			title: localize2('aexusToggleCompletionChimeTitle', "Aexus: Toggle Agent Completion Chime"),
			category: localize2('aexusCategory', "Aexus"),
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const config = accessor.get(IConfigurationService);
		const notifications = accessor.get(INotificationService);
		const current = config.getValue<boolean>(AEXUS_COMPLETION_CHIME_CONFIG_KEY) !== false;
		const next = !current;
		await config.updateValue(AEXUS_COMPLETION_CHIME_CONFIG_KEY, next, ConfigurationTarget.USER);
		notifications.status(
			next
				? `$(unmute) ${localize('adeChimeOn', "Agent completion chime enabled")}`
				: `$(mute) ${localize('adeChimeOff', "Agent completion chime muted")}`,
			{ hideAfter: 2200 },
		);
	}
});

export function playSoftCompletionChime(): boolean {
	try {
		const g = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
		const AudioCtor = g.AudioContext ?? g.webkitAudioContext;
		if (!AudioCtor) {
			return false;
		}
		const ctx = new AudioCtor();
		const now = ctx.currentTime;
		const playNote = (freq: number, startOffset: number, duration: number, peakGain: number) => {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.setValueAtTime(freq, now + startOffset);
			gain.gain.setValueAtTime(0.0001, now + startOffset);
			gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.02);
			gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(now + startOffset);
			osc.stop(now + startOffset + duration + 0.02);
		};
		playNote(587.33, 0, 0.16, 0.04); // D5
		playNote(880.0, 0.09, 0.22, 0.035); // A5
		setTimeout(() => { void ctx.close().catch(() => undefined); }, 450);
		return true;
	} catch {
		return false;
	}
}

export class AdeCompletionChimeContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeCompletionChime';
	private readonly prevStatusByKey = new Map<string, AdeAgentStatus | undefined>();

	constructor(
		@IAdeProjectsService private readonly projects: IAdeProjectsService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super();
		for (const agent of this.projects.agents) {
			this.prevStatusByKey.set(`${agent.projectId}\0${agent.id}`, agent.status);
		}
		this._register(this.projects.onDidChange(kind => {
			if (kind !== 'selection' && kind !== 'order') {
				this.checkTransitions();
			}
		}));
	}

	private checkTransitions(): void {
		const enabled = this.configurationService.getValue<boolean>(AEXUS_COMPLETION_CHIME_CONFIG_KEY) !== false;
		let shouldChime = false;
		const liveKeys = new Set<string>();
		for (const agent of this.projects.agents) {
			const key = `${agent.projectId}\0${agent.id}`;
			liveKeys.add(key);
			const prev = this.prevStatusByKey.get(key);
			if (prev === 'working' && (agent.status === 'idle' || agent.status === 'pending')) {
				shouldChime = true;
			}
			this.prevStatusByKey.set(key, agent.status);
		}
		for (const key of this.prevStatusByKey.keys()) {
			if (!liveKeys.has(key)) {
				this.prevStatusByKey.delete(key);
			}
		}
		if (shouldChime && enabled) {
			playSoftCompletionChime();
		}
	}
}

registerWorkbenchContribution2(AdeCompletionChimeContribution.ID, AdeCompletionChimeContribution, WorkbenchPhase.AfterRestored);
